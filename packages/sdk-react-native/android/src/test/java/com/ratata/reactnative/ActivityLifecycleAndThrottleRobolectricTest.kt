package com.ratata.reactnative

import android.app.Activity
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.MotionEvent
import android.view.View
import android.view.Window
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.ratata.replay.core.DeviceThrottleController
import com.ratata.replay.core.LifecycleState
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpCodec
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.RtrpPayload
import com.ratata.replay.core.TouchPhase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class RotatingTestActivity : Activity() {
    var simulatedConfigChange: Boolean = false
    override fun isChangingConfigurations(): Boolean = simulatedConfigChange
}

class ThrowingWindowTestActivity : Activity() {
    var throwOnGetWindow: Boolean = false
    override fun getWindow(): Window? {
        if (throwOnGetWindow) {
            throw RuntimeException("simulated_window_failure_during_start_capture")
        }
        return super.getWindow()
    }
}

class SilentlyDestroyableActivity : Activity() {
    var simulatedDestroyed: Boolean = false
    var simulatedConfigChange: Boolean = false
    override fun isDestroyed(): Boolean = simulatedDestroyed || super.isDestroyed()
    override fun isChangingConfigurations(): Boolean = simulatedConfigChange || super.isChangingConfigurations()
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ActivityLifecycleAndThrottleRobolectricTest {

    @Test
    fun rotationGuardEmitsViewportEventInsteadOfBackgroundAndOnDrawSetsDirtyBitOnly() {
        val controller = Robolectric.buildActivity(RotatingTestActivity::class.java).setup()
        val activity = controller.get()
        activity.setContentView(FrameLayout(activity))

        var fgCount = 0
        var bgCount = 0
        val viewports = ArrayList<RecordPayload.ViewportEvent>()
        val trims = ArrayList<Int>()

        val tracker = ActivityLifecycleTracker(
            onForeground = { fgCount++ },
            onBackground = { bgCount++ },
            onViewportChanged = { viewports.add(it) },
            onTrimMemorySignal = { trims.add(it) },
            onTouch = { _, _ -> },
        )
        tracker.register(activity.application, activity)

        // Initially dirty flag set on attach; consume it
        assertTrue(tracker.consumeDirtyFlag())
        assertFalse(tracker.consumeDirtyFlag())

        // Trigger draw pass -> OnDrawListener sets ONLY dirty = true
        activity.window.decorView.viewTreeObserver.dispatchOnDraw()
        assertTrue(tracker.dirty.get())

        // Simulate device rotation (isChangingConfigurations == true)
        activity.simulatedConfigChange = true
        tracker.onActivityPaused(activity)
        tracker.onActivityStopped(activity)
        assertEquals("rotation must NOT emit Background", 0, bgCount)
        assertTrue("rotation must emit ViewportEvent", viewports.isNotEmpty())

        // Resume new activity after rotation
        activity.simulatedConfigChange = false
        tracker.onActivityStarted(activity)
        assertEquals(0, bgCount)
        assertEquals(0, fgCount)

        // Genuine background (isChangingConfigurations == false)
        tracker.onActivityPaused(activity)
        tracker.onActivityStopped(activity)
        assertEquals("genuine background must emit onBackground once", 1, bgCount)

        // Forward onTrimMemory
        tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(listOf(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW), trims)

        tracker.unregister()
    }

    @Test
    fun trimMemoryThrottlesEngineAndFiveErrorsTripCircuitBreaker() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val spoolDir = File(activity.cacheDir, "ratata_cb_test_${System.nanoTime()}")
        var errorEvents = 0
        var fatalTriggered = false
        var lastStatus: AndroidReplayEngine.StatusSnapshot? = null

        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            mainHandler = null,
        )
        engine.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) = Unit
                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    lastStatus = status
                }
                override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) {
                    errorEvents++
                    if (fatal) fatalTriggered = true
                }
            },
        )

        assertTrue(
            engine.startCapture(
                AndroidReplayEngine.StartCaptureConfig(
                    sessionId = "01941234-5678-7000-8000-000000000201",
                ),
                initialActivity = activity,
            ),
        )

        // Trigger TRIM_MEMORY_RUNNING_LOW via lifecycle tracker -> throttled 256 nodes (lowRamMode = true)
        engine.getLifecycleTracker().onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
        val afterLow = engine.getStatus()
        assertTrue(afterLow.lowRamMode)
        assertEquals(DeviceThrottleController.LOW_RAM_MAX_NODES, engine.getThrottleController().currentDecision().maxNodesPerFrame)

        // Trigger 5 consecutive errors on circuit breaker -> trips OPEN cleanly
        repeat(5) { idx ->
            engine.getCircuitBreaker().recordFailure(RuntimeException("boom #$idx"))
        }

        assertTrue(engine.getCircuitBreaker().isOpen)
        assertTrue(fatalTriggered)
        assertEquals(5, errorEvents)
        assertEquals("error", lastStatus?.state)
        assertTrue(lastStatus?.circuitBreakerTripped == true)
        assertFalse(engine.getStatus().active)

        // Subsequent startCapture refuses cleanly while circuit breaker is open
        assertFalse(
            engine.startCapture(
                AndroidReplayEngine.StartCaptureConfig(sessionId = "01941234-5678-7000-8000-000000000202"),
            ),
        )
        spoolDir.deleteRecursively()
    }

    @Test
    fun stopThenRestartResetsStartedActivitiesAndConfigChangeStateAndDispatchesOffMainThreadSafely() {
        val controller = Robolectric.buildActivity(RotatingTestActivity::class.java).setup()
        val activity = controller.get()
        activity.setContentView(FrameLayout(activity))

        var bgCount = 0
        var errorCount = 0
        val tracker = ActivityLifecycleTracker(
            onForeground = {},
            onBackground = { bgCount++ },
            onViewportChanged = {},
            onTrimMemorySignal = {},
            onTouch = { _, _ -> },
            onError = { errorCount++ },
        )

        // 1. Register with active activity (startedActivities=1), simulate pending config change, then stop (unregister)
        tracker.register(activity.application, activity)
        activity.simulatedConfigChange = true
        tracker.onActivityPaused(activity)
        tracker.unregister()

        // 2. Restart without initialActivity, then receive start -> stop -> MUST fire onBackground()!
        activity.simulatedConfigChange = false
        tracker.register(activity.application, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityStopped(activity)
        assertEquals("stop -> restart -> start -> stop must fire onBackground cleanly", 1, bgCount)
        assertEquals(0, errorCount)
        tracker.unregister()

        // 3. Off-main-thread register & unregister safely dispatches Window.callback / VTO mutations to main thread
        val bgDone = CountDownLatch(1)
        val worker = Thread {
            try {
                tracker.register(activity.application, activity)
            } finally {
                bgDone.countDown()
            }
        }
        worker.start()
        assertTrue(bgDone.await(5, TimeUnit.SECONDS))
        Shadows.shadowOf(Looper.getMainLooper()).idle()
        assertTrue("Window.callback should be wrapped on main thread", activity.window.callback is FixedWindowCallback)

        val unregDone = CountDownLatch(1)
        Thread {
            try {
                tracker.unregister()
            } finally {
                unregDone.countDown()
            }
        }.start()
        assertTrue(unregDone.await(5, TimeUnit.SECONDS))
        Shadows.shadowOf(Looper.getMainLooper()).idle()
        assertTrue("Window.callback must be inert after unregister", (activity.window.callback as FixedWindowCallback).inertMode)
        assertEquals(0, errorCount)
    }

    @Test
    fun installedCallbacksUsesWeakReferenceValuesAndUnregisterCleansUpAttachWithoutRegister() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.setContentView(FrameLayout(activity))

        val tracker = ActivityLifecycleTracker(
            onForeground = {},
            onBackground = {},
            onViewportChanged = {},
            onTrimMemorySignal = {},
            onTouch = { _, _ -> },
        )

        // Attach directly WITHOUT calling register() (mirrors non-Application context fallback)
        tracker.attachToActivity(activity)

        val installedField = ActivityLifecycleTracker::class.java.getDeclaredField("installedCallbacks")
        installedField.isAccessible = true
        val installedMap = installedField.get(tracker) as Map<*, *>
        assertEquals(1, installedMap.size)

        val storedValue = installedMap[activity]
        assertTrue(
            "installedCallbacks values MUST be WeakReference<FixedWindowCallback> to break value->delegate->Activity cycle",
            storedValue is WeakReference<*>,
        )
        assertFalse(
            "installedCallbacks must NOT store FixedWindowCallback directly",
            storedValue is FixedWindowCallback,
        )
        val wrapped = (storedValue as WeakReference<*>).get() as FixedWindowCallback
        assertSame(activity.window.callback, wrapped)
        assertFalse(wrapped.inertMode)

        // Verify OnDrawListener is currently attached
        assertTrue(tracker.consumeDirtyFlag())
        assertFalse(tracker.consumeDirtyFlag())
        activity.window.decorView.viewTreeObserver.dispatchOnDraw()
        assertTrue("OnDrawListener must be active after attachToActivity", tracker.dirty.get())
        assertTrue(tracker.consumeDirtyFlag())

        // Call unregister() WITHOUT ever having called register() -> MUST clean up everything!
        tracker.unregister()
        assertTrue("unregister() must clear installedCallbacks even when !registered", installedMap.isEmpty())
        assertTrue("unregister() must mark attached FixedWindowCallback inert even when !registered", wrapped.inertMode)
        assertNull("unregister() must clear currentActivity even when !registered", tracker.currentActivity)

        // Dispatch onDraw again -> OnDrawListener MUST have been detached!
        activity.window.decorView.viewTreeObserver.dispatchOnDraw()
        assertFalse("OnDrawListener must be detached by unregister() even when !registered", tracker.dirty.get())
    }

    @Test
    fun secondEngineOnSameActivityCapturesTouchesWhileSameEngineReusesCallbackWithoutDoubleWrapping() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.setContentView(FrameLayout(activity))

        val spoolDir1 = File(activity.cacheDir, "ratata_owner_eng1_${System.nanoTime()}")
        val spoolDir2 = File(activity.cacheDir, "ratata_owner_eng2_${System.nanoTime()}")
        var fakeClockMs = 1766289600000L

        val engine1 = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir1,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = null,
        )
        val engine2 = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir2,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = null,
        )

        fun dispatchTap(xPx: Float, yPx: Float) {
            val down = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, xPx, yPx, 0)
            activity.window.callback.dispatchTouchEvent(down)
            down.recycle()

            fakeClockMs += 60L
            val up = MotionEvent.obtain(fakeClockMs - 60L, fakeClockMs, MotionEvent.ACTION_UP, xPx + 1f, yPx + 1f, 0)
            activity.window.callback.dispatchTouchEvent(up)
            up.recycle()
        }

        try {
            val cfg1 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000000961",
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg2 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000000962",
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )

            // 1. Engine 1 starts on Activity -> installs cb1 owned by engine1's tracker
            assertTrue(engine1.startCapture(cfg1, initialActivity = activity))
            val cb1 = activity.window.callback as FixedWindowCallback
            assertFalse(cb1.inertMode)
            assertTrue(cb1.isOwnedBy(engine1.getLifecycleTracker()))
            assertFalse(cb1.isOwnedBy(engine2.getLifecycleTracker()))

            // 2. Same-engine stop -> start MUST reactivate cb1 WITHOUT double-wrapping
            assertTrue(engine1.stopCapture(isFinal = false))
            assertTrue("cb1 must be inert after engine1.stopCapture", cb1.inertMode)
            assertSame(cb1, activity.window.callback)

            assertTrue(engine1.startCapture(cfg1, initialActivity = activity))
            assertSame("same-engine restart must reuse cb1 without double-wrapping", cb1, activity.window.callback)
            assertFalse("cb1 must be reactivated on same-engine restart", cb1.inertMode)

            // 3. Stop engine1 -> cb1 becomes inert pass-through on window.callback
            assertTrue(engine1.stopCapture(isFinal = false))
            assertTrue("cb1 must be inert after engine1 stops", cb1.inertMode)
            assertSame(cb1, activity.window.callback)

            // 4. Start engine2 on the SAME Activity (RN Catalyst reload / Fast Refresh scenario)
            assertTrue(engine2.startCapture(cfg2, initialActivity = activity))
            val cb2 = activity.window.callback as FixedWindowCallback
            assertNotSame("engine2 must wrap with its own FixedWindowCallback instead of hijacking cb1", cb1, cb2)
            assertSame("cb2 must preserve non-clobbering delegate chain over inert cb1", cb1, cb2.delegate)
            assertTrue(cb2.isOwnedBy(engine2.getLifecycleTracker()))
            assertFalse(cb2.inertMode)
            assertTrue("engine1's cb1 must remain inert after engine2 starts", cb1.inertMode)

            // 5. Dispatch tap on Activity -> engine2 MUST capture TouchEvent (0x03), cb1 stays inert!
            fakeClockMs += 100L
            dispatchTap(120f, 240f)
            assertEquals("engine2 must flush chunk containing touch events", 1, engine2.flushChunks(isFinal = true))

            val spooled2 = engine2.drainSpool(10)
            assertEquals(1, spooled2.size)
            val decoded2 = RtrpCodec.decodeChunk(spooled2[0].payload)
            val touchRecords2 = (decoded2.payload as RtrpPayload.Mobile).records
                .mapNotNull { it.payload as? RecordPayload.TouchEvent }
            assertTrue(
                "engine2 must receive >= 1 TouchEvent (0x03) after engine1 stopped, got ${touchRecords2.size}",
                touchRecords2.size >= 1,
            )
            assertTrue("cb1 must stay inert during and after engine2 touch capture", cb1.inertMode)
            assertEquals("stopped engine1 must not capture touches meant for engine2", 0, engine1.flushChunks(isFinal = false))

            // 6. Engine 2 stop -> start also reuses cb2 without double-wrapping while cb1 stays inert
            assertTrue(engine2.stopCapture(isFinal = false))
            assertTrue(cb2.inertMode)
            assertTrue(engine2.startCapture(cfg2, initialActivity = activity))
            assertSame("engine2 restart must reuse cb2 without double-wrapping", cb2, activity.window.callback)
            assertFalse(cb2.inertMode)
            assertTrue(cb1.inertMode)

            assertTrue(engine2.stopCapture(isFinal = false))
        } finally {
            engine1.stopCapture(isFinal = false)
            engine2.stopCapture(isFinal = false)
            engine1.getUploader().shutdown()
            engine2.getUploader().shutdown()
            spoolDir1.deleteRecursively()
            spoolDir2.deleteRecursively()
        }
    }

    private data class LifecycleTestHarness(
        val activity: Activity,
        val root: LinearLayout,
        val spoolDir: File,
        val engine: AndroidReplayEngine,
        val tickCount: AtomicInteger,
        val captureCount: AtomicInteger,
        val statusHistory: MutableList<AndroidReplayEngine.StatusSnapshot>,
    ) {
        fun advanceTicks(count: Int, stepMs: Long) {
            val looper = Shadows.shadowOf(Looper.getMainLooper())
            repeat(count) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(stepMs, TimeUnit.MILLISECONDS)
            }
        }

        fun resetCounters() {
            tickCount.set(0)
            captureCount.set(0)
        }

        fun tearDown() {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    private fun createLifecycleHarness(tag: String, sessionSuffix: String): LifecycleTestHarness {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(activity).apply { text = "Lifecycle Probe $tag" })
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val spoolDir = File(activity.cacheDir, "ratata_lc_${tag}_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val captureCount = AtomicInteger(0)
        val statusHistory = ArrayList<AndroidReplayEngine.StatusSnapshot>()
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view ->
                if (view === root) {
                    captureCount.incrementAndGet()
                }
            },
        )
        engine.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) = Unit
                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    statusHistory.add(status)
                }
                override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) = Unit
            },
        )
        val started = engine.startCapture(
            AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-00000000$sessionSuffix",
                throttleMs = 120L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            ),
            initialActivity = activity,
        )
        assertTrue("startCapture must succeed for $tag", started)
        return LifecycleTestHarness(activity, root, spoolDir, engine, tickCount, captureCount, statusHistory)
    }

    @Test
    fun backgroundLruTrimMemoryAndOnLowMemoryRecoverCleanlyOnForegroundWithSingleTickerChain() {
        val trimScenarios: List<Pair<String, (ActivityLifecycleTracker) -> Unit>> = listOf(
            "TRIM_MEMORY_BACKGROUND" to { it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) },
            "TRIM_MEMORY_MODERATE" to {
                @Suppress("DEPRECATION")
                it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_MODERATE)
            },
            "TRIM_MEMORY_COMPLETE" to {
                @Suppress("DEPRECATION")
                it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
            },
            "onLowMemory" to { it.onLowMemory() },
        )

        for ((idx, scenario) in trimScenarios.withIndex()) {
            val (label, triggerTrim) = scenario
            val h = createLifecycleHarness("fix1_$idx", "097$idx")
            try {
                val tracker = h.engine.getLifecycleTracker()
                // Background -> deliver background LRU trim / onLowMemory -> confirm paused with 0 ticks
                tracker.onActivityStopped(h.activity)
                triggerTrim(tracker)
                assertEquals("$label while backgrounded must be paused", "paused", h.engine.getStatus().state)

                h.resetCounters()
                h.advanceTicks(3, 120L)
                assertEquals("$label must fire 0 ticks while backgrounded", 0, h.tickCount.get())
                assertEquals("$label must capture 0 frames while backgrounded", 0, h.captureCount.get())

                // Return to foreground -> MUST clear background trim and resume single ticker chain
                tracker.onActivityStarted(h.activity)
                val fgStatus = h.engine.getStatus()
                assertEquals("$label must resume active on foreground", "active", fgStatus.state)
                assertNull("$label must clear pause reason on foreground", fgStatus.reason)
                assertEquals(
                    DeviceThrottleController.ThrottleLevel.NORMAL,
                    h.engine.getThrottleController().currentDecision().level,
                )

                h.resetCounters()
                h.advanceTicks(3, 120L)
                assertEquals("$label must fire exact 3 ticks across 3 x 120ms (single chain)", 3, h.tickCount.get())
                assertEquals("$label must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())
            } finally {
                h.tearDown()
            }
        }
    }

    @Test
    fun trimMemoryCriticalRecoversViaTrimZeroOrModerateAloneWithResumedEventAndSingleTickerChain() {
        val h = createLifecycleHarness("fix2", "0980")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. Trigger TRIM_MEMORY_RUNNING_CRITICAL -> pauses engine & cancels ticker
            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            val pausedStatus = h.engine.getStatus()
            assertEquals("paused", pausedStatus.state)
            assertEquals("memory_critical", pausedStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks while paused by RUNNING_CRITICAL", 0, h.tickCount.get())
            assertEquals("0 captures while paused by RUNNING_CRITICAL", 0, h.captureCount.get())

            // Drain any chunk flushed on pause so we inspect the post-recovery chunk cleanly
            h.engine.drainSpool(10).forEach { h.engine.ackSpoolChunk(it.chunkId) }

            // 2. Recover via onTrimMemory(0) ALONE (without calling resumeCapture())
            tracker.onTrimMemory(0)
            val activeStatus = h.engine.getStatus()
            assertEquals("handleTrimMemory(0) alone must resume active state", "active", activeStatus.state)
            assertNull("reason must clear to null upon active recovery", activeStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("recovery via trim(0) must fire exact 3 ticks across 3 x 120ms", 3, h.tickCount.get())
            assertEquals("recovery via trim(0) must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())

            // Verify flushed RTRP chunk contains LifecycleEvent(RESUMED)
            assertEquals(1, h.engine.flushChunks(isFinal = false))
            val resumedChunks = h.engine.drainSpool(10)
            assertEquals(1, resumedChunks.size)
            val decoded = RtrpCodec.decodeChunk(resumedChunks[0].payload)
            val lifecycleStates = (decoded.payload as RtrpPayload.Mobile).records
                .mapNotNull { (it.payload as? RecordPayload.LifecycleEvent)?.state }
            assertTrue(
                "flushed chunk after trim(0) recovery must record LifecycleEvent(RESUMED), got $lifecycleStates",
                lifecycleStates.contains(LifecycleState.RESUMED),
            )
            h.engine.ackSpoolChunk(resumedChunks[0].chunkId)

            // 3. Recovery to THROTTLED via TRIM_MEMORY_RUNNING_MODERATE (1000ms cadence)
            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            assertEquals("paused", h.engine.getStatus().state)
            h.engine.drainSpool(10).forEach { h.engine.ackSpoolChunk(it.chunkId) }

            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
            assertEquals("active", h.engine.getStatus().state)
            assertNull(h.engine.getStatus().reason)
            assertEquals(
                DeviceThrottleController.ThrottleLevel.THROTTLED,
                h.engine.getThrottleController().currentDecision().level,
            )

            h.resetCounters()
            h.advanceTicks(3, DeviceThrottleController.DEFAULT_THROTTLED_INTERVAL_MS)
            assertEquals("recovery to THROTTLED must fire exact 3 ticks at 1000ms cadence", 3, h.tickCount.get())
            assertEquals("recovery to THROTTLED must capture exact 3 frames at 1000ms cadence", 3, h.captureCount.get())

            assertEquals(1, h.engine.flushChunks(isFinal = false))
            val modChunk = h.engine.drainSpool(10).single()
            val modLifecycle = (RtrpCodec.decodeChunk(modChunk.payload).payload as RtrpPayload.Mobile).records
                .mapNotNull { (it.payload as? RecordPayload.LifecycleEvent)?.state }
            assertTrue(
                "recovery to THROTTLED must record LifecycleEvent(RESUMED), got $modLifecycle",
                modLifecycle.contains(LifecycleState.RESUMED),
            )
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun explicitPauseThenBackgroundThenResumeWhileBackgroundedStaysPausedUntilForeground() {
        val h = createLifecycleHarness("fix3a", "0981")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. Explicitly pause on a privacy screen, then background the app
            h.engine.pauseCapture("privacy_screen")
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("privacy_screen", h.engine.getStatus().reason)

            tracker.onActivityStopped(h.activity)
            assertEquals("paused", h.engine.getStatus().state)
            assertFalse(h.engine.getThrottleController().isInForeground)

            // 2. JS calls resumeCapture() while app is STILL in background -> MUST stay paused ("background") with 0 ticks!
            h.engine.resumeCapture()
            val bgStatus = h.engine.getStatus()
            assertEquals("resumeCapture() while backgrounded must remain paused", "paused", bgStatus.state)
            assertEquals("reason must update from explicit pause to background", "background", bgStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 background ticks allowed after resumeCapture() in background", 0, h.tickCount.get())
            assertEquals("0 background captures allowed after resumeCapture() in background", 0, h.captureCount.get())

            // 3. Return to foreground -> MUST resume active cleanly with single ticker chain
            tracker.onActivityStarted(h.activity)
            val fgStatus = h.engine.getStatus()
            assertEquals("active", fgStatus.state)
            assertNull(fgStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("foreground resume must fire exact 3 ticks across 3 x 120ms", 3, h.tickCount.get())
            assertEquals("foreground resume must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun trimMemoryCriticalThenBackgroundThenTrimZeroWhileBackgroundedStaysPausedUntilForeground() {
        val h = createLifecycleHarness("fix3b", "0982")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. Pause via RUNNING_CRITICAL while foreground, then go to background
            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("memory_critical", h.engine.getStatus().reason)

            tracker.onActivityStopped(h.activity)
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("background", h.engine.getStatus().reason)

            // 2. Memory pressure clears via onTrimMemory(0) while STILL backgrounded -> MUST stay paused with 0 ticks!
            tracker.onTrimMemory(0)
            assertEquals("trim(0) while backgrounded must stay paused", "paused", h.engine.getStatus().state)
            assertEquals("background", h.engine.getStatus().reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks allowed after trim(0) while backgrounded", 0, h.tickCount.get())
            assertEquals("0 captures allowed after trim(0) while backgrounded", 0, h.captureCount.get())

            // 3. Return to foreground -> MUST resume active cleanly with single ticker chain
            tracker.onActivityStarted(h.activity)
            assertEquals("active", h.engine.getStatus().state)
            assertNull(h.engine.getStatus().reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("foreground resume must fire exact 3 ticks across 3 x 120ms", 3, h.tickCount.get())
            assertEquals("foreground resume must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun explicitPauseAcrossBackgroundAndForegroundStaysPausedUntilExplicitResume() {
        val h = createLifecycleHarness("coherence", "0983")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. Explicit pause -> background -> foreground while STILL explicitly paused
            h.engine.pauseCapture("privacy_screen")
            tracker.onActivityStopped(h.activity)
            tracker.onActivityStarted(h.activity)

            val stillPaused = h.engine.getStatus()
            assertEquals("foreground return while explicitly paused must remain paused", "paused", stillPaused.state)
            assertEquals("explicit pause reason must be preserved across bg/fg", "privacy_screen", stillPaused.reason)
            assertTrue(h.engine.getThrottleController().isInForeground)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks while still explicitly paused after foreground", 0, h.tickCount.get())
            assertEquals("0 captures while still explicitly paused after foreground", 0, h.captureCount.get())

            // 2. Now resumeCapture() -> immediately resumes active with single ticker chain
            h.engine.resumeCapture()
            val resumed = h.engine.getStatus()
            assertEquals("active", resumed.state)
            assertNull(resumed.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("explicit resume must fire exact 3 ticks across 3 x 120ms", 3, h.tickCount.get())
            assertEquals("explicit resume must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun trimMemoryUiHiddenBeforeOnActivityStoppedStaysPausedWithNoResumedAndRecoversOnForeground() {
        val h = createLifecycleHarness("ui_hidden", "0984")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. RUNNING_CRITICAL (15) pauses engine
            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("memory_critical", h.engine.getStatus().reason)
            h.engine.drainSpool(10).forEach { h.engine.ackSpoolChunk(it.chunkId) }

            // 2. TRIM_MEMORY_UI_HIDDEN (20) arrives BEFORE onActivityStopped -> MUST stay paused, 0 ticks, NO RESUMED!
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
            val uiHiddenStatus = h.engine.getStatus()
            assertEquals("TRIM_MEMORY_UI_HIDDEN after RUNNING_CRITICAL must stay paused", "paused", uiHiddenStatus.state)
            assertEquals("ui_hidden", uiHiddenStatus.reason)
            assertFalse(uiHiddenStatus.active)
            assertTrue(uiHiddenStatus.paused)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks allowed after TRIM_MEMORY_UI_HIDDEN", 0, h.tickCount.get())
            assertEquals("0 captures allowed after TRIM_MEMORY_UI_HIDDEN", 0, h.captureCount.get())
            assertEquals("no bogus RESUMED record should be buffered on UI_HIDDEN", 0, uiHiddenStatus.bufferedRecords)

            // 3. onActivityStopped arrives -> reason updates cleanly from ui_hidden to background, still 0 ticks
            tracker.onActivityStopped(h.activity)
            val bgStatus = h.engine.getStatus()
            assertEquals("paused", bgStatus.state)
            assertEquals("background", bgStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks while backgrounded after UI_HIDDEN", 0, h.tickCount.get())
            assertEquals("0 captures while backgrounded after UI_HIDDEN", 0, h.captureCount.get())

            // 4. onActivityStarted -> clears UI_HIDDEN and recovers to active with single ticker chain + RESUMED on wire
            tracker.onActivityStarted(h.activity)
            val fgStatus = h.engine.getStatus()
            assertEquals("active", fgStatus.state)
            assertNull(fgStatus.reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("foreground recovery must fire exact 3 ticks across 3 x 120ms", 3, h.tickCount.get())
            assertEquals("foreground recovery must capture exact 3 frames across 3 x 120ms", 3, h.captureCount.get())

            assertEquals(1, h.engine.flushChunks(isFinal = false))
            val resumedChunk = h.engine.drainSpool(10).single()
            val states = (RtrpCodec.decodeChunk(resumedChunk.payload).payload as RtrpPayload.Mobile).records
                .mapNotNull { (it.payload as? RecordPayload.LifecycleEvent)?.state }
            assertTrue("post-foreground chunk must contain LifecycleEvent(RESUMED), got $states", states.contains(LifecycleState.RESUMED))
            h.engine.ackSpoolChunk(resumedChunk.chunkId)

            // 5. RUNNING_LOW (10, THROTTLED) -> TRIM_MEMORY_UI_HIDDEN (20) -> MUST pause (NEVER unthrottle to NORMAL!)
            @Suppress("DEPRECATION")
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
            assertEquals("active", h.engine.getStatus().state)
            assertEquals(
                DeviceThrottleController.ThrottleLevel.THROTTLED,
                h.engine.getThrottleController().currentDecision().level,
            )

            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("ui_hidden", h.engine.getStatus().reason)
            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals("0 ticks after RUNNING_LOW -> UI_HIDDEN", 0, h.tickCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun postUnregisterSnapshotDispatchCallbacksDoNotReactivateWindowCallbackOrReattachOnDrawListener() {
        // Part 1: Direct ActivityLifecycleTracker post-unregister AOSP snapshot dispatch race
        val controller = Robolectric.buildActivity(RotatingTestActivity::class.java).setup()
        val activity = controller.get()
        activity.setContentView(FrameLayout(activity))

        var fgCount = 0
        var bgCount = 0
        var vpCount = 0
        var trimCount = 0
        val tracker = ActivityLifecycleTracker(
            onForeground = { fgCount++ },
            onBackground = { bgCount++ },
            onViewportChanged = { vpCount++ },
            onTrimMemorySignal = { trimCount++ },
            onTouch = { _, _ -> },
        )
        tracker.register(activity.application, activity)
        val wrapped = activity.window.callback as FixedWindowCallback
        assertFalse("FixedWindowCallback must start active", wrapped.inertMode)
        assertTrue(tracker.consumeDirtyFlag())
        activity.window.decorView.viewTreeObserver.dispatchOnDraw()
        assertTrue("OnDrawListener must be attached before unregister", tracker.dirty.get())

        tracker.unregister()
        assertTrue("FixedWindowCallback must be inert after unregister", wrapped.inertMode)
        assertNull(tracker.currentActivity)
        tracker.dirty.set(false)

        // Simulate stale AOSP snapshot-array dispatches arriving after unregister()
        activity.simulatedConfigChange = true
        tracker.onActivityCreated(activity, Bundle())
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        tracker.onActivityPaused(activity)
        tracker.onActivityStopped(activity)
        tracker.onActivitySaveInstanceState(activity, Bundle())
        tracker.onActivityDestroyed(activity)
        tracker.onConfigurationChanged(Configuration())
        tracker.onLowMemory()
        @Suppress("DEPRECATION")
        tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)

        assertTrue("post-unregister callbacks must NOT reactivate FixedWindowCallback", wrapped.inertMode)
        assertNull("post-unregister callbacks must NOT repopulate currentActivity", tracker.currentActivity)
        assertEquals(0, fgCount)
        assertEquals(0, bgCount)
        assertEquals(0, vpCount)
        assertEquals(0, trimCount)
        activity.window.decorView.viewTreeObserver.dispatchOnDraw()
        assertFalse("post-unregister callbacks must NOT re-attach OnDrawListener", tracker.dirty.get())

        // Part 2: Engine after circuit-breaker trip stays completely inert on stale snapshot dispatches
        val h = createLifecycleHarness("unreg_cb", "0985")
        try {
            val cb = h.activity.window.callback as FixedWindowCallback
            assertFalse(cb.inertMode)

            repeat(5) { idx ->
                h.engine.getCircuitBreaker().recordFailure(RuntimeException("cb_trip_$idx"))
            }
            assertTrue(h.engine.getCircuitBreaker().isOpen)
            assertTrue("circuit-breaker trip must mark FixedWindowCallback inert", cb.inertMode)
            h.engine.getLifecycleTracker().dirty.set(false)

            // Deliver stale snapshot dispatches after breaker unregistered tracker
            h.engine.getLifecycleTracker().onActivityStarted(h.activity)
            h.engine.getLifecycleTracker().onActivityResumed(h.activity)
            h.engine.getLifecycleTracker().onTrimMemory(0)

            assertTrue("stale callbacks after breaker trip must NOT reactivate FixedWindowCallback", cb.inertMode)
            h.activity.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertFalse("stale callbacks after breaker trip must NOT re-attach OnDrawListener", h.engine.getLifecycleTracker().dirty.get())
            assertEquals("error", h.engine.getStatus().state)
            assertEquals("circuit_breaker_tripped", h.engine.getStatus().reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals(0, h.tickCount.get())
            assertEquals(0, h.captureCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun repeatedStartCaptureWithInitialActivityAfterNullInitialActivityAttachesHooksAndCapturesFrames() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(activity).apply { text = "Repeated Start Probe" })
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val spoolDir = File(activity.cacheDir, "ratata_repeat_start_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val captureCount = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view ->
                if (view === root) {
                    captureCount.incrementAndGet()
                }
            },
        )
        try {
            val cfg1 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000000991",
                throttleMs = 120L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg2 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000000992",
                throttleMs = 120L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg3 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000000993",
                throttleMs = 120L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )

            // 1. First startCapture with initialActivity = null (early RN bootstrap before Activity attached)
            assertTrue(engine.startCapture(cfg1, initialActivity = null))
            assertNull(engine.getLifecycleTracker().currentActivity)

            // 2. Second startCapture(cfg2, activity) WITHOUT intervening stopCapture() MUST attach activity!
            assertTrue(engine.startCapture(cfg2, initialActivity = activity))
            assertSame(
                "repeated startCapture(cfg2, activity) must attach initialActivity",
                activity,
                engine.getLifecycleTracker().currentActivity,
            )
            assertTrue("Window.callback must be wrapped with FixedWindowCallback", activity.window.callback is FixedWindowCallback)
            assertFalse("FixedWindowCallback must be active", (activity.window.callback as FixedWindowCallback).inertMode)

            // Verify OnDrawListener is attached
            assertTrue(engine.getLifecycleTracker().consumeDirtyFlag())
            assertFalse(engine.getLifecycleTracker().consumeDirtyFlag())
            activity.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("OnDrawListener must set dirty=true on draw", engine.getLifecycleTracker().dirty.get())

            // Verify real frames are captured across 3 ticks
            tickCount.set(0)
            captureCount.set(0)
            val looper = Shadows.shadowOf(Looper.getMainLooper())
            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals("repeated startCapture must drive single 3-tick chain", 3, tickCount.get())
            assertEquals("repeated startCapture must capture 3 real frames", 3, captureCount.get())

            assertEquals(1, engine.flushChunks(isFinal = false))
            val chunk = engine.drainSpool(10).single()
            val decoded = RtrpCodec.decodeChunk(chunk.payload)
            assertEquals(cfg2.sessionId, decoded.header.sessionId)
            val strings = (decoded.payload as RtrpPayload.Mobile).records
                .mapNotNull { it.payload as? RecordPayload.StringTableAppend }
                .flatMap { it.strings }
            assertTrue("captured frame must contain view text, got $strings", strings.contains("Repeated Start Probe"))
            engine.ackSpoolChunk(chunk.chunkId)

            // 3. After onActivityStopped detaches OnDrawListener, startCapture(cfg3, activity) must re-attach & capture!
            engine.getLifecycleTracker().onActivityStopped(activity)
            assertEquals("paused", engine.getStatus().state)

            assertTrue(engine.startCapture(cfg3, initialActivity = activity))
            assertEquals("active", engine.getStatus().state)
            assertSame(activity, engine.getLifecycleTracker().currentActivity)
            assertTrue(engine.getLifecycleTracker().consumeDirtyFlag())
            activity.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("OnDrawListener must be re-attached after background -> startCapture", engine.getLifecycleTracker().dirty.get())

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals(3, captureCount.get())
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun coldStartOnCreateStartCaptureOnStartOnStopUiHiddenAndForegroundRecoversWithoutDeadlock() {
        val controller = Robolectric.buildActivity(Activity::class.java).create()
        val activity = controller.get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(activity).apply { text = "Cold Start Activity" })
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val spoolDir = File(activity.cacheDir, "ratata_cold_start_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val captureCount = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view ->
                if (view === root) captureCount.incrementAndGet()
            },
        )
        try {
            // 1. startCapture called inside Activity.onCreate() BEFORE onStart()
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000994",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = activity,
                ),
            )
            // 2. Android finishes cold-start lifecycle: onStart() -> onResume() (MUST NOT double-count Activity!)
            controller.start().resume()
            assertEquals("active", engine.getStatus().state)

            // 3. User backgrounds app: onPause() -> onStop() MUST pause engine cleanly in background!
            controller.pause().stop()
            assertEquals("onStop() after onCreate->startCapture->onStart must pause in background", "paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)

            val looper = Shadows.shadowOf(Looper.getMainLooper())
            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals("0 ticks while backgrounded", 0, tickCount.get())
            assertEquals("0 captures while backgrounded", 0, captureCount.get())

            // 4. Android delivers TRIM_MEMORY_UI_HIDDEN -> user returns via onRestart() -> onStart() -> onResume()
            activity.application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
            assertEquals("paused", engine.getStatus().state)

            controller.restart().resume()
            assertEquals("engine MUST recover from UI_HIDDEN to active on foreground (no deadlock!)", "active", engine.getStatus().state)
            assertNull("reason must clear to null after foreground recovery", engine.getStatus().reason)

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals("recovered foreground must fire exact 3 ticks (single ticker chain)", 3, tickCount.get())
            assertEquals("recovered foreground must capture exact 3 frames", 3, captureCount.get())

            // 5. Also verify UI_HIDDEN arriving BEFORE onStop() -> onRestart()/onStart() recovers cleanly
            activity.application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
            assertEquals("paused", engine.getStatus().state)
            assertEquals("ui_hidden", engine.getStatus().reason)

            controller.pause().stop()
            assertEquals("paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)

            controller.restart().resume()
            assertEquals("active", engine.getStatus().state)
            assertNull(engine.getStatus().reason)

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals(3, captureCount.get())
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun repeatedStartCaptureAfterBackgroundThenStartAndStopPausesCleanlyInBackground() {
        val h = createLifecycleHarness("repeat_bg_fg_bg", "0995")
        try {
            val tracker = h.engine.getLifecycleTracker()

            // 1. Background after cfg1
            tracker.onActivityStopped(h.activity)
            assertEquals("paused", h.engine.getStatus().state)
            assertEquals("background", h.engine.getStatus().reason)

            // 2. Repeated startCapture(cfg2, act) while act was stopped (RN currentActivity still non-null)
            assertTrue(
                h.engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000996",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = h.activity,
                ),
            )
            assertEquals("active", h.engine.getStatus().state)

            // 3. Subsequent foreground start -> background stop MUST NOT double-count and MUST pause cleanly!
            tracker.onActivityStarted(h.activity)
            tracker.onActivityStopped(h.activity)
            assertEquals("final onActivityStopped must pause engine in background", "paused", h.engine.getStatus().state)
            assertEquals("background", h.engine.getStatus().reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals(0, h.tickCount.get())
            assertEquals(0, h.captureCount.get())

            // 4. Subsequent foreground start recovers cleanly
            tracker.onActivityStarted(h.activity)
            assertEquals("active", h.engine.getStatus().state)
            assertNull(h.engine.getStatus().reason)

            h.resetCounters()
            h.advanceTicks(3, 120L)
            assertEquals(3, h.tickCount.get())
            assertEquals(3, h.captureCount.get())
        } finally {
            h.tearDown()
        }
    }

    @Test
    fun multiActivityTransitionsDoNotFalselyBackgroundAndDestroyWithoutStopCleanlyBackgrounds() {
        val act1 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val act2 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply { orientation = LinearLayout.VERTICAL }
        root1.addView(TextView(act1).apply { text = "Activity One" })
        act1.setContentView(root1)
        val root2 = LinearLayout(act2).apply { orientation = LinearLayout.VERTICAL }
        root2.addView(TextView(act2).apply { text = "Activity Two" })
        act2.setContentView(root2)
        for (act in listOf(act1, act2)) {
            act.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act.window.decorView.layout(0, 0, 360, 800)
        }

        val spoolDir = File(act1.cacheDir, "ratata_multi_act_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val captureCount = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view ->
                if (view === root1 || view === root2) captureCount.incrementAndGet()
            },
        )
        try {
            val looper = Shadows.shadowOf(Looper.getMainLooper())
            val tracker = engine.getLifecycleTracker()

            // Case A: startCapture(cfg, null) -> onActivityStarted(act2) -> onActivityStopped(act1)
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000997",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = null,
                ),
            )
            tracker.onActivityStarted(act2)
            tracker.onActivityStopped(act1)
            assertEquals("stopping act1 while act2 is foreground must NOT falsely background", "active", engine.getStatus().state)
            assertSame(act2, tracker.currentActivity)

            // act2's OnDrawListener must still be attached!
            assertTrue(tracker.consumeDirtyFlag())
            assertFalse(tracker.consumeDirtyFlag())
            act2.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("act2 OnDrawListener must stay attached after act1 stops", tracker.dirty.get())

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals(3, captureCount.get())

            // Case B: startCapture(cfg1, act1) -> startCapture(cfg2, act2) -> onActivityStopped(act1)
            assertTrue(engine.stopCapture(isFinal = false))
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000998",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000999",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act2,
                ),
            )
            tracker.onActivityStopped(act1)
            assertEquals("stopping act1 while act2 is foreground via repeated startCapture must stay active", "active", engine.getStatus().state)

            // Stopping act2 now empties the started set -> cleanly pauses in background
            tracker.onActivityStopped(act2)
            assertEquals("stopping final foreground act2 must pause in background", "paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)

            // Case C: onActivityStarted(act2) -> onActivityDestroyed(act2) WITHOUT prior onActivityStopped pauses cleanly
            tracker.onActivityStarted(act2)
            assertEquals("active", engine.getStatus().state)
            tracker.onActivityDestroyed(act2)
            assertEquals("destroying last started activity without onStop must pause in background", "paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun backgroundLruTrimsAndOnLowMemoryAfterRepeatedStartCaptureWhileStoppedRecoverOnForeground() {
        val trimScenarios: List<Pair<String, (ActivityLifecycleTracker) -> Unit>> = listOf(
            "TRIM_MEMORY_UI_HIDDEN" to { it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) },
            "TRIM_MEMORY_BACKGROUND" to { it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) },
            "TRIM_MEMORY_MODERATE" to {
                @Suppress("DEPRECATION")
                it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_MODERATE)
            },
            "TRIM_MEMORY_COMPLETE" to {
                @Suppress("DEPRECATION")
                it.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
            },
            "onLowMemory" to { it.onLowMemory() },
        )

        for ((idx, scenario) in trimScenarios.withIndex()) {
            val (label, triggerTrim) = scenario
            val h = createLifecycleHarness("w7_fix1_rep_$idx", "095$idx")
            try {
                val tracker = h.engine.getLifecycleTracker()

                // 1. Background after cfg1, then repeated startCapture(cfg2, act) while act is still stopped
                //    (mirrors RN currentActivity remaining non-null when stopped -> startedActivitySet non-empty!)
                tracker.onActivityStopped(h.activity)
                assertEquals("paused", h.engine.getStatus().state)

                assertTrue(
                    h.engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-00000000195$idx",
                            throttleMs = 120L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = h.activity,
                    ),
                )
                assertEquals("active", h.engine.getStatus().state)

                // 2. Deliver background-LRU trim or onLowMemory while startedActivitySet is non-empty -> pauses cleanly
                triggerTrim(tracker)
                val paused = h.engine.getStatus()
                assertEquals("$label must pause engine", "paused", paused.state)
                h.engine.drainSpool(10).forEach { h.engine.ackSpoolChunk(it.chunkId) }

                h.resetCounters()
                h.advanceTicks(3, 120L)
                assertEquals("$label must fire 0 ticks while paused", 0, h.tickCount.get())
                assertEquals("$label must capture 0 frames while paused", 0, h.captureCount.get())

                // 3. Foreground returns via onStart -> onResume -> MUST recover cleanly (ZERO deadlock!)
                tracker.onActivityStarted(h.activity)
                tracker.onActivityResumed(h.activity)
                val active = h.engine.getStatus()
                assertEquals("$label must recover to active on foreground without deadlock", "active", active.state)
                assertNull("$label must clear pause reason upon foreground recovery", active.reason)

                h.resetCounters()
                h.advanceTicks(3, 120L)
                assertEquals("$label must run exact single 3-tick chain after recovery", 3, h.tickCount.get())
                assertEquals("$label must capture exact 3 frames after recovery", 3, h.captureCount.get())

                assertEquals(1, h.engine.flushChunks(isFinal = false))
                val chunk = h.engine.drainSpool(10).single()
                val lcStates = (RtrpCodec.decodeChunk(chunk.payload).payload as RtrpPayload.Mobile).records
                    .mapNotNull { (it.payload as? RecordPayload.LifecycleEvent)?.state }
                assertTrue(
                    "$label post-recovery chunk must record LifecycleEvent(RESUMED), got $lcStates",
                    lcStates.contains(LifecycleState.RESUMED),
                )
            } finally {
                h.tearDown()
            }
        }
    }

    @Test
    fun coldStartMultiActivityDirectResumeAndRotationRecoverFromUiHiddenWithoutDeadlock() {
        // Part A: Cold-start onCreate -> startCapture(cfg, act) -> UI_HIDDEN -> onStart -> onResume
        run {
            val controller = Robolectric.buildActivity(Activity::class.java).create()
            val activity = controller.get()
            val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            root.addView(TextView(activity).apply { text = "Cold Start UI_HIDDEN" })
            activity.setContentView(root)
            activity.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            activity.window.decorView.layout(0, 0, 360, 800)

            val spoolDir = File(activity.cacheDir, "ratata_w7_cold_uih_${System.nanoTime()}")
            val tickCount = AtomicInteger(0)
            val captureCount = AtomicInteger(0)
            val countingHandler = object : Handler(Looper.getMainLooper()) {
                override fun dispatchMessage(msg: Message) {
                    tickCount.incrementAndGet()
                    super.dispatchMessage(msg)
                }
            }
            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = countingHandler,
                viewInspectorHook = { view -> if (view === root) captureCount.incrementAndGet() },
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001960",
                            throttleMs = 120L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = activity,
                    ),
                )
                activity.application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
                assertEquals("paused", engine.getStatus().state)
                assertEquals("ui_hidden", engine.getStatus().reason)

                controller.start().resume()
                assertEquals("cold-start onStart+onResume must clear UI_HIDDEN deadlock", "active", engine.getStatus().state)
                assertNull(engine.getStatus().reason)

                val looper = Shadows.shadowOf(Looper.getMainLooper())
                tickCount.set(0)
                captureCount.set(0)
                repeat(3) {
                    engine.getLifecycleTracker().dirty.set(true)
                    looper.idleFor(120L, TimeUnit.MILLISECONDS)
                }
                assertEquals(3, tickCount.get())
                assertEquals(3, captureCount.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part B: Multi-activity startCapture(act1) -> UI_HIDDEN -> onStart(act2) -> onResume(act2) -> onStop(act1)
        // Part C: Direct onResume(act2) after UI_HIDDEN without intervening onStart
        run {
            val act1 = Robolectric.buildActivity(Activity::class.java).setup().get()
            val act2 = Robolectric.buildActivity(Activity::class.java).setup().get()
            val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Act1" }) }
            val root2 = LinearLayout(act2).apply { addView(TextView(act2).apply { text = "Act2" }) }
            act1.setContentView(root1)
            act2.setContentView(root2)
            for (act in listOf(act1, act2)) {
                act.window.decorView.measure(
                    View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
                )
                act.window.decorView.layout(0, 0, 360, 800)
            }

            val spoolDir = File(act1.cacheDir, "ratata_w7_multi_uih_${System.nanoTime()}")
            val tickCount = AtomicInteger(0)
            val cap2Count = AtomicInteger(0)
            val countingHandler = object : Handler(Looper.getMainLooper()) {
                override fun dispatchMessage(msg: Message) {
                    tickCount.incrementAndGet()
                    super.dispatchMessage(msg)
                }
            }
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = countingHandler,
                viewInspectorHook = { view -> if (view === root2) cap2Count.incrementAndGet() },
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001961",
                            throttleMs = 120L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )
                val tracker = engine.getLifecycleTracker()
                val looper = Shadows.shadowOf(Looper.getMainLooper())

                // Part B: UI_HIDDEN while act1 started -> onStart(act2) -> onResume(act2) -> onStop(act1)
                tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
                assertEquals("paused", engine.getStatus().state)
                assertEquals("ui_hidden", engine.getStatus().reason)

                tracker.onActivityStarted(act2)
                tracker.onActivityResumed(act2)
                tracker.onActivityStopped(act1)
                assertEquals("starting act2 must clear UI_HIDDEN deadlock", "active", engine.getStatus().state)
                assertNull(engine.getStatus().reason)
                assertSame(act2, tracker.currentActivity)

                tickCount.set(0)
                cap2Count.set(0)
                repeat(3) {
                    tracker.dirty.set(true)
                    looper.idleFor(120L, TimeUnit.MILLISECONDS)
                }
                assertEquals(3, tickCount.get())
                assertEquals(3, cap2Count.get())

                // Part C: Direct onResume(act2) without onStart after UI_HIDDEN also recovers cleanly
                tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
                assertEquals("paused", engine.getStatus().state)
                assertEquals("ui_hidden", engine.getStatus().reason)

                tracker.onActivityResumed(act2)
                assertEquals("direct onResume must clear UI_HIDDEN deadlock", "active", engine.getStatus().state)
                assertNull(engine.getStatus().reason)

                tickCount.set(0)
                cap2Count.set(0)
                repeat(3) {
                    tracker.dirty.set(true)
                    looper.idleFor(120L, TimeUnit.MILLISECONDS)
                }
                assertEquals(3, tickCount.get())
                assertEquals(3, cap2Count.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part D: Config-change rotation with intervening UI_HIDDEN recovers to active AND emits ViewportEvent
        run {
            val rotAct = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
            rotAct.setContentView(FrameLayout(rotAct))
            var fgCount = 0
            var vpCount = 0
            val tracker = ActivityLifecycleTracker(
                onForeground = { fgCount++ },
                onBackground = {},
                onViewportChanged = { vpCount++ },
                onTrimMemorySignal = {},
                onTouch = { _, _ -> },
            )
            tracker.register(rotAct.application, rotAct)
            rotAct.simulatedConfigChange = true
            tracker.onActivityPaused(rotAct)
            tracker.onActivityStopped(rotAct)
            tracker.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
            vpCount = 0
            fgCount = 0
            rotAct.simulatedConfigChange = false
            tracker.onActivityStarted(rotAct)
            assertEquals("rotation with intervening UI_HIDDEN must still emit ViewportEvent", 1, vpCount)
            assertEquals("rotation with intervening UI_HIDDEN must also invoke onForeground", 1, fgCount)
            tracker.unregister()
        }
    }

    @Test
    fun multiWindowTopActivityStopAndDestroyPromotesRemainingStartedActivityAndKeepsCapturing() {
        val act1 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val act2 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Bottom Activity 1" }) }
        val root2 = LinearLayout(act2).apply { addView(TextView(act2).apply { text = "Top Activity 2" }) }
        act1.setContentView(root1)
        act2.setContentView(root2)
        for (act in listOf(act1, act2)) {
            act.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act.window.decorView.layout(0, 0, 360, 800)
        }

        val spoolDir = File(act1.cacheDir, "ratata_w7_multiwin_promote_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val cap1 = AtomicInteger(0)
        val cap2 = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view ->
                if (view === root1) cap1.incrementAndGet()
                if (view === root2) cap2.incrementAndGet()
            },
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001962",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            val tracker = engine.getLifecycleTracker()
            val looper = Shadows.shadowOf(Looper.getMainLooper())

            // Both act1 and act2 are started (split-screen / translucent dialog over act1)
            tracker.onActivityStarted(act2)
            tracker.onActivityResumed(act2)
            assertSame(act2, tracker.currentActivity)
            val cb2 = act2.window.callback as FixedWindowCallback
            assertFalse(cb2.inertMode)

            // Case A: act2 stops, then destroys WITHOUT immediate onActivityResumed(act1)
            tracker.onActivityStopped(act2)
            assertEquals("active", engine.getStatus().state)
            assertSame("stopping act2 must immediately promote remaining started act1", act1, tracker.currentActivity)

            tracker.onActivityDestroyed(act2)
            assertEquals("active", engine.getStatus().state)
            assertSame("destroying act2 must keep promoted act1 as currentActivity (never null)", act1, tracker.currentActivity)
            assertTrue("destroyed act2 FixedWindowCallback must be marked inert", cb2.inertMode)

            // Verify act1's OnDrawListener is attached and active
            assertTrue(tracker.consumeDirtyFlag())
            assertFalse(tracker.consumeDirtyFlag())
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("act1 OnDrawListener must stay attached after act2 destroys", tracker.dirty.get())

            // Verify ticker captures real frames from act1 (not 0 frames!)
            tickCount.set(0)
            cap1.set(0)
            cap2.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals("promoted act1 must capture 3 frames across 3 ticks", 3, cap1.get())
            assertEquals("destroyed act2 must capture 0 frames", 0, cap2.get())

            // Case B: Direct onActivityDestroyed(act2) without prior onActivityStopped(act2) also promotes act1
            tracker.onActivityStarted(act2)
            tracker.onActivityResumed(act2)
            assertSame(act2, tracker.currentActivity)

            tracker.onActivityDestroyed(act2)
            assertEquals("active", engine.getStatus().state)
            assertSame("direct destroy of act2 must promote act1", act1, tracker.currentActivity)
            assertTrue(tracker.consumeDirtyFlag())
            assertFalse(tracker.consumeDirtyFlag())
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("act1 OnDrawListener must be attached after direct destroy of act2", tracker.dirty.get())

            tickCount.set(0)
            cap1.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals(3, cap1.get())

            // Finally stopping act1 empties startedActivitySet -> cleanly pauses in background
            tracker.onActivityStopped(act1)
            assertEquals("paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun perActivityConfigChangeTrackingPreventsSecondaryRotationFromSuppressingPrimaryBackground() {
        val act1 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
        val act2 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Primary Non-Rotating" }) }
        val root2 = LinearLayout(act2).apply { addView(TextView(act2).apply { text = "Secondary Rotating" }) }
        act1.setContentView(root1)
        act2.setContentView(root2)
        for (act in listOf(act1, act2)) {
            act.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act.window.decorView.layout(0, 0, 360, 800)
        }

        val spoolDir = File(act1.cacheDir, "ratata_w7_per_act_cfg_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val captureCount = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view -> if (view === root1 || view === root2) captureCount.incrementAndGet() },
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001963",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            val tracker = engine.getLifecycleTracker()
            val looper = Shadows.shadowOf(Looper.getMainLooper())

            // Secondary Activity act2 starts, then rotates & destroys (isChangingConfigurations == true)
            tracker.onActivityStarted(act2)
            tracker.onActivityResumed(act2)
            act2.simulatedConfigChange = true
            tracker.onActivityPaused(act2)
            tracker.onActivityStopped(act2)
            tracker.onActivityDestroyed(act2)
            assertEquals("act1 still started -> must remain active", "active", engine.getStatus().state)
            assertSame(act1, tracker.currentActivity)

            // User presses Home -> act1 pauses and stops with isChangingConfigurations == false
            act1.simulatedConfigChange = false
            tracker.onActivityPaused(act1)
            tracker.onActivityStopped(act1)

            assertEquals("act2 rotation must NOT suppress onBackground() when act1 stops normally", "paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals("0 ticks allowed after act1 backgrounds", 0, tickCount.get())
            assertEquals("0 captures allowed after act1 backgrounds", 0, captureCount.get())

            // Returning to foreground resumes cleanly with single 3-tick chain
            tracker.onActivityStarted(act1)
            assertEquals("active", engine.getStatus().state)
            assertNull(engine.getStatus().reason)

            tickCount.set(0)
            captureCount.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals(3, captureCount.get())
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun onActivityResumedEnforcesStartedInvariantAcrossTranslucentDialogDismissOrdersAndDirectDestroy() {
        val act1 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val act2 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Primary Resumed Activity" }) }
        val root2 = LinearLayout(act2).apply { addView(TextView(act2).apply { text = "Translucent Dialog Activity" }) }
        act1.setContentView(root1)
        act2.setContentView(root2)
        for (act in listOf(act1, act2)) {
            act.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act.window.decorView.layout(0, 0, 360, 800)
        }

        val spoolDir = File(act1.cacheDir, "ratata_w9_fix3_resumed_${System.nanoTime()}")
        val tickCount = AtomicInteger(0)
        val cap1 = AtomicInteger(0)
        val countingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                tickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = countingHandler,
            viewInspectorHook = { view -> if (view === root1) cap1.incrementAndGet() },
        )
        try {
            val looper = Shadows.shadowOf(Looper.getMainLooper())
            val tracker = engine.getLifecycleTracker()

            // Order 1: startCapture(cfg, null) -> onActivityResumed(act1) -> translucent dialog act2
            // dismisses in standard order (onResumed(act1) BEFORE onStopped(act2) -> onDestroyed(act2))
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001970",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = null,
                ),
            )
            tracker.onActivityResumed(act1)
            tracker.onActivityPaused(act1)
            tracker.onActivityStarted(act2)
            tracker.onActivityResumed(act2)
            tracker.onActivityPaused(act2)
            tracker.onActivityResumed(act1)
            tracker.onActivityStopped(act2)
            tracker.onActivityDestroyed(act2)

            assertEquals("dismissing translucent act2 while act1 is resumed must stay active", "active", engine.getStatus().state)
            assertNull(engine.getStatus().reason)
            assertSame(act1, tracker.currentActivity)

            assertTrue(tracker.consumeDirtyFlag())
            assertFalse(tracker.consumeDirtyFlag())
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("act1 OnDrawListener must stay attached after act2 dismiss", tracker.dirty.get())

            tickCount.set(0)
            cap1.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals("act1 must capture 3 frames after translucent dialog dismiss (Order 1)", 3, cap1.get())

            // Order 2: startCapture(cfg, null) while act1 was already paused -> act2 opens & stops
            // BEFORE onActivityResumed(act1) (causes PAUSED(background) on stop, then MUST recover to ACTIVE!)
            assertTrue(engine.stopCapture(isFinal = false))
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001971",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = null,
                ),
            )
            tracker.onActivityStarted(act2)
            tracker.onActivityResumed(act2)
            tracker.onActivityPaused(act2)
            tracker.onActivityStopped(act2)
            assertEquals("paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)

            tracker.onActivityResumed(act1)
            tracker.onActivityDestroyed(act2)
            assertEquals("onActivityResumed(act1) after act2 stopped must recover to active", "active", engine.getStatus().state)
            assertNull(engine.getStatus().reason)
            assertSame(act1, tracker.currentActivity)

            tickCount.set(0)
            cap1.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(3, tickCount.get())
            assertEquals("act1 must capture 3 frames after recovery from PAUSED(background) (Order 2)", 3, cap1.get())

            // Order 3: startCapture(cfg, null) -> onActivityResumed(act1) -> direct onActivityDestroyed(act1)
            // without intervening onStop MUST cleanly background the engine!
            assertTrue(engine.stopCapture(isFinal = false))
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001972",
                        throttleMs = 120L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = null,
                ),
            )
            tracker.onActivityResumed(act1)
            assertEquals("active", engine.getStatus().state)
            assertSame(act1, tracker.currentActivity)

            tracker.onActivityDestroyed(act1)
            assertEquals("direct destroy of sole resumed activity must pause engine in background", "paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)
            assertNull("currentActivity must become null when sole resumed activity destroys", tracker.currentActivity)

            tickCount.set(0)
            cap1.set(0)
            repeat(3) {
                tracker.dirty.set(true)
                looper.idleFor(120L, TimeUnit.MILLISECONDS)
            }
            assertEquals(0, tickCount.get())
            assertEquals(0, cap1.get())
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun crossThreadStaleAttachUiHooksNeverClobbersLiveActivityOrArmsDestroyedActivity() {
        // Case A: Background thread calls startCapture(cfg, act1); BEFORE Main Looper drains the posted
        // attachUiHooksOnMain(act1), Main Thread transitions to act2 and destroys act1.
        run {
            val act1Controller = Robolectric.buildActivity(Activity::class.java).setup()
            val act2Controller = Robolectric.buildActivity(Activity::class.java).setup()
            val act1 = act1Controller.get()
            val act2 = act2Controller.get()
            val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Stale Act1" }) }
            val root2 = LinearLayout(act2).apply { addView(TextView(act2).apply { text = "Live Act2" }) }
            act1.setContentView(root1)
            act2.setContentView(root2)
            for (act in listOf(act1, act2)) {
                act.window.decorView.measure(
                    View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
                )
                act.window.decorView.layout(0, 0, 360, 800)
            }

            val spoolDir = File(act1.cacheDir, "ratata_w9_fix4a_${System.nanoTime()}")
            val cap1 = AtomicInteger(0)
            val cap2 = AtomicInteger(0)
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
                viewInspectorHook = { view ->
                    if (view === root1) cap1.incrementAndGet()
                    if (view === root2) cap2.incrementAndGet()
                },
            )
            try {
                val cfg = AndroidReplayEngine.StartCaptureConfig(
                    sessionId = "01941234-5678-7000-8000-000000001973",
                    throttleMs = 120L,
                    flushIntervalMs = 60_000L,
                    uploadMode = AndroidReplayEngine.UploadMode.JS,
                )
                // Call startCapture on background thread (mirrors RN mqt_native_modules), queueing attachUiHooksOnMain(act1)
                val bgDone = CountDownLatch(1)
                var bgStarted = false
                Thread {
                    try {
                        bgStarted = engine.startCapture(cfg, initialActivity = act1)
                    } finally {
                        bgDone.countDown()
                    }
                }.start()
                assertTrue(bgDone.await(5, TimeUnit.SECONDS))
                assertTrue(bgStarted)

                val tracker = engine.getLifecycleTracker()
                // Before Main Looper drains stale attachUiHooksOnMain(act1), Main Thread transitions to act2 & destroys act1
                tracker.onActivityStarted(act2)
                tracker.onActivityResumed(act2)
                tracker.onActivityStopped(act1)
                act1Controller.pause().stop().destroy()
                tracker.onActivityDestroyed(act1)
                assertTrue("act1 should be destroyed", act1.isDestroyed)
                assertSame(act2, tracker.currentActivity)

                // Now drain the Main Looper so the stale queued attachUiHooksOnMain(act1) Runnable executes!
                val looper = Shadows.shadowOf(Looper.getMainLooper())
                looper.idle()

                // 1. Live foreground act2 MUST keep its OnDrawListener intact!
                tracker.dirty.set(false)
                act2.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertTrue("stale attachUiHooksOnMain(act1) must NOT detach live act2's OnDrawListener", tracker.dirty.get())

                // 2. Destroyed act1 MUST NOT receive an active FixedWindowCallback or OnDrawListener!
                val act1Cb = act1.window.callback
                assertFalse(
                    "stale attachUiHooksOnMain(act1) must NOT install an active FixedWindowCallback on destroyed act1",
                    act1Cb is FixedWindowCallback && !act1Cb.inertMode,
                )
                tracker.dirty.set(false)
                act1.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertFalse("destroyed act1 must NOT have OnDrawListener attached", tracker.dirty.get())

                // 3. act2 captures frames cleanly across 3 draw-driven ticks
                cap1.set(0)
                cap2.set(0)
                repeat(3) {
                    act2.window.decorView.viewTreeObserver.dispatchOnDraw()
                    looper.idleFor(120L, TimeUnit.MILLISECONDS)
                }
                assertEquals("live act2 must capture 3 frames via its intact OnDrawListener", 3, cap2.get())
                assertEquals("destroyed act1 must capture 0 frames", 0, cap1.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Case B: Background thread calls startCapture(cfg, act1); BEFORE Main Looper drains,
        // Main Thread backgrounds & destroys act1 -> zero active FixedWindowCallback & zero OnDrawListener on act1!
        run {
            val act1Controller = Robolectric.buildActivity(Activity::class.java).setup()
            val act1 = act1Controller.get()
            act1.setContentView(FrameLayout(act1))

            val spoolDir = File(act1.cacheDir, "ratata_w9_fix4b_${System.nanoTime()}")
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
            )
            try {
                val cfg = AndroidReplayEngine.StartCaptureConfig(
                    sessionId = "01941234-5678-7000-8000-000000001974",
                    throttleMs = 120L,
                    flushIntervalMs = 60_000L,
                    uploadMode = AndroidReplayEngine.UploadMode.JS,
                )
                val bgDone = CountDownLatch(1)
                Thread {
                    try {
                        engine.startCapture(cfg, initialActivity = act1)
                    } finally {
                        bgDone.countDown()
                    }
                }.start()
                assertTrue(bgDone.await(5, TimeUnit.SECONDS))

                val tracker = engine.getLifecycleTracker()
                tracker.onActivityStopped(act1)
                act1Controller.pause().stop().destroy()
                tracker.onActivityDestroyed(act1)
                assertEquals("paused", engine.getStatus().state)
                assertEquals("background", engine.getStatus().reason)
                assertNull(tracker.currentActivity)

                // Drain stale attachUiHooksOnMain(act1) Runnable on Main Looper
                Shadows.shadowOf(Looper.getMainLooper()).idle()

                val act1Cb = act1.window.callback
                assertFalse(
                    "stale attachUiHooksOnMain(act1) must NOT install active FixedWindowCallback on destroyed/backgrounded act1",
                    act1Cb is FixedWindowCallback && !act1Cb.inertMode,
                )
                tracker.dirty.set(false)
                act1.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertFalse("stale attachUiHooksOnMain(act1) must NOT attach OnDrawListener on destroyed act1", tracker.dirty.get())

                // Passing an already-destroyed Activity directly to startCapture / attachToActivity is also ignored
                assertTrue(engine.startCapture(cfg, initialActivity = act1))
                assertNull("destroyed initialActivity must be treated as null", tracker.currentActivity)
                tracker.attachToActivity(act1)
                assertNull("attachToActivity must ignore destroyed activity", tracker.currentActivity)
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun repeatedRegisterAndStartCaptureClearsStaleConfigChangeFlagsAcrossSessions() {
        // Part 1: Repeated startCapture(cfg2, act1) after changingConfigActivities[act1] = true
        // MUST clear changingConfigActivities so subsequent normal backgrounding pauses cleanly!
        run {
            val act1 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
            val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Config Reset Act1" }) }
            act1.setContentView(root1)
            act1.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act1.window.decorView.layout(0, 0, 360, 800)

            val spoolDir = File(act1.cacheDir, "ratata_w9_fix5a_${System.nanoTime()}")
            val tickCount = AtomicInteger(0)
            val countingHandler = object : Handler(Looper.getMainLooper()) {
                override fun dispatchMessage(msg: Message) {
                    tickCount.incrementAndGet()
                    super.dispatchMessage(msg)
                }
            }
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = countingHandler,
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001975",
                            throttleMs = 120L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )
                val tracker = engine.getLifecycleTracker()

                // Mark changingConfigActivities[act1] = true during session 1
                act1.simulatedConfigChange = true
                tracker.onActivityPaused(act1)

                // Repeated startCapture(cfg2, act1) without stopCapture MUST clear changingConfigActivities!
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001976",
                            throttleMs = 120L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )

                // Normal backgrounding (isChangingConfigurations == false) MUST pause engine!
                act1.simulatedConfigChange = false
                tracker.onActivityPaused(act1)
                tracker.onActivityStopped(act1)
                assertEquals("repeated startCapture must clear stale changingConfigActivities so normal stop pauses", "paused", engine.getStatus().state)
                assertEquals("background", engine.getStatus().reason)

                val looper = Shadows.shadowOf(Looper.getMainLooper())
                tickCount.set(0)
                repeat(3) {
                    tracker.dirty.set(true)
                    looper.idleFor(120L, TimeUnit.MILLISECONDS)
                }
                assertEquals(0, tickCount.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part 2: Repeated register(app, act2) while awaitingConfigChangeStart == true MUST clear it
        // so unrelated act3 start does NOT emit a spurious ViewportEvent!
        run {
            val act1 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
            val act2 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
            val act3 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
            for (act in listOf(act1, act2, act3)) {
                act.setContentView(FrameLayout(act))
            }

            var vpCount = 0
            val tracker = ActivityLifecycleTracker(
                onForeground = {},
                onBackground = {},
                onViewportChanged = { vpCount++ },
                onTrimMemorySignal = {},
                onTouch = { _, _ -> },
            )
            try {
                tracker.register(act1.application, act1)
                act1.simulatedConfigChange = true
                tracker.onActivityPaused(act1)
                tracker.onActivityStopped(act1) // sets awaitingConfigChangeStart = true

                // Repeated register(app, act2) while already registered MUST clear awaitingConfigChangeStart
                tracker.register(act1.application, act2)
                vpCount = 0

                // Unrelated act3 starts -> MUST NOT emit a spurious ViewportEvent!
                tracker.onActivityStarted(act3)
                assertEquals("repeated register must clear stale awaitingConfigChangeStart (no spurious ViewportEvent)", 0, vpCount)
            } finally {
                tracker.unregister()
            }
        }
    }

    @Test
    fun repeatedStartCaptureWithNullOrDestroyedActAfterBackgroundStopDoesNotCaptureStoppedActivity() {
        val act1 = Robolectric.buildActivity(RotatingTestActivity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(act1).apply { text = "Session 1 Backgrounded Screen" })
        }
        act1.setContentView(root1)
        act1.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        act1.window.decorView.layout(0, 0, 360, 800)

        val act2Controller = Robolectric.buildActivity(Activity::class.java).setup()
        val destroyedAct2 = act2Controller.get()
        destroyedAct2.setContentView(FrameLayout(destroyedAct2))
        act2Controller.pause().stop().destroy()
        assertTrue("destroyedAct2 must be destroyed", destroyedAct2.isDestroyed)

        val spoolDir = File(act1.cacheDir, "ratata_w10_fix1_stopped_${System.nanoTime()}")
        val cap1 = AtomicInteger(0)
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = Handler(Looper.getMainLooper()),
            viewInspectorHook = { view -> if (view === root1) cap1.incrementAndGet() },
        )
        val looper = Shadows.shadowOf(Looper.getMainLooper())
        try {
            val cfg1 = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000001a01",
                throttleMs = 100L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg2Null = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000001a02",
                throttleMs = 100L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg2Destroyed = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000001a03",
                throttleMs = 100L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )
            val cfg3Live = AndroidReplayEngine.StartCaptureConfig(
                sessionId = "01941234-5678-7000-8000-000000001a04",
                throttleMs = 100L,
                flushIntervalMs = 60_000L,
                uploadMode = AndroidReplayEngine.UploadMode.JS,
            )

            // 1. Session 1 starts on act1, draw pass sets dirty = true, then app backgrounds normally
            assertTrue(engine.startCapture(cfg1, initialActivity = act1))
            val tracker = engine.getLifecycleTracker()
            assertSame(act1, tracker.currentActivity)
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue("onDraw must mark dirty = true before stop", tracker.dirty.get())

            tracker.onActivityPaused(act1)
            tracker.onActivityStopped(act1)
            assertEquals("paused", engine.getStatus().state)
            assertEquals("background", engine.getStatus().reason)
            assertNull("onActivityStopped with no started activities must clear currentActivity", tracker.currentActivity)
            assertFalse("onActivityStopped with no started activities must clear dirty flag", tracker.dirty.get())

            // Drain any Session 1 background chunk before starting Session 2
            engine.drainSpool(10).forEach { engine.ackSpoolChunk(it.chunkId) }

            // 2. Repeated startCapture(cfg2Null, null) while backgrounded MUST NOT capture stopped act1
            cap1.set(0)
            assertTrue(engine.startCapture(cfg2Null, initialActivity = null))
            assertNull("startCapture(cfg2, null) after background stop must keep currentActivity == null", tracker.currentActivity)
            assertFalse("startCapture(cfg2, null) after background stop must keep dirty == false", tracker.dirty.get())

            looper.idleFor(250L, TimeUnit.MILLISECONDS)
            assertEquals("0 frames of Session 1's stopped act1 may be captured after startCapture(cfg2, null)", 0, cap1.get())
            assertNull(tracker.currentActivity)
            assertEquals("0 chunks should be produced while backgrounded with no started Activity", 0, engine.flushChunks(isFinal = false))

            // 3. Repeat with destroyedAct2 (isDestroyed == true) -> still currentActivity == null and 0 frames
            assertTrue(engine.startCapture(cfg2Destroyed, initialActivity = destroyedAct2))
            assertNull("startCapture(cfg2, destroyedAct2) after background stop must keep currentActivity == null", tracker.currentActivity)
            assertFalse("startCapture(cfg2, destroyedAct2) after background stop must keep dirty == false", tracker.dirty.get())

            looper.idleFor(250L, TimeUnit.MILLISECONDS)
            assertEquals("0 frames of stopped act1 may be captured after startCapture(cfg2, destroyedAct2)", 0, cap1.get())
            assertNull(tracker.currentActivity)

            // 4. Subsequent foreground return (onActivityStarted + onActivityResumed) cleanly resumes Session 2 capture!
            tracker.onActivityStarted(act1)
            tracker.onActivityResumed(act1)
            assertSame("foreground return must attach act1", act1, tracker.currentActivity)
            assertTrue("foreground return must set dirty = true", tracker.dirty.get())

            looper.idleFor(150L, TimeUnit.MILLISECONDS)
            assertTrue("foreground return in Session 2 must capture live act1 (>= 1 frame)", cap1.get() >= 1)
            assertEquals(1, engine.flushChunks(isFinal = false))
            val fgChunk = engine.drainSpool(10).single()
            val decoded = RtrpCodec.decodeChunk(fgChunk.payload)
            assertEquals(cfg2Destroyed.sessionId, decoded.header.sessionId)
            val strings = (decoded.payload as RtrpPayload.Mobile).records
                .mapNotNull { it.payload as? RecordPayload.StringTableAppend }
                .flatMap { it.strings }
            assertTrue("Session 2 foreground capture must contain act1 view text, got $strings", strings.contains("Session 1 Backgrounded Screen"))
            engine.ackSpoolChunk(fgChunk.chunkId)

            // 5. While act1 IS live & started in foreground, startCapture(cfg3Live, null) preserves live act1
            assertTrue(engine.startCapture(cfg3Live, initialActivity = null))
            assertSame("startCapture(cfg3, null) while act1 is live in foreground must preserve act1", act1, tracker.currentActivity)

            // 6. Direct onActivityDestroyed(act1) also clears both currentActivity and dirty cleanly
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertTrue(tracker.dirty.get())
            tracker.onActivityDestroyed(act1)
            assertNull("onActivityDestroyed with no remaining started activities must clear currentActivity", tracker.currentActivity)
            assertFalse("onActivityDestroyed with no remaining started activities must clear dirty", tracker.dirty.get())
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun startCaptureReentrantCircuitBreakerTripPreservesErrorReasonReturnsFalseAndDoesNotClobberStatus() {
        val hostAct = Robolectric.buildActivity(Activity::class.java).setup().get()
        hostAct.setContentView(FrameLayout(hostAct))

        // Part A: Re-entrant 5th-error CB trip synchronously inside startCapture() -> register() -> installWindowCallbackOnMain()
        run {
            val throwingAct = Robolectric.buildActivity(ThrowingWindowTestActivity::class.java).setup().get()
            throwingAct.setContentView(FrameLayout(throwingAct))
            assertFalse(throwingAct.isDestroyed)

            val spoolDir = File(hostAct.cacheDir, "ratata_w10_fix2_start_cb_${System.nanoTime()}")
            val tickCount = AtomicInteger(0)
            val countingHandler = object : Handler(Looper.getMainLooper()) {
                override fun dispatchMessage(msg: Message) {
                    tickCount.incrementAndGet()
                    super.dispatchMessage(msg)
                }
            }
            val emittedStatuses = ArrayList<Triple<String, String?, Boolean>>()
            val statusObservedInsideFatalError = ArrayList<Triple<String, String?, Boolean>>()
            val engine = AndroidReplayEngine(
                context = hostAct,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = countingHandler,
            )
            engine.setListener(
                object : AndroidReplayEngine.Listener {
                    override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) = Unit
                    override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                        emittedStatuses.add(Triple(status.state, status.reason, status.circuitBreakerTripped))
                    }
                    override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) {
                        if (fatal) {
                            val s = engine.getStatus()
                            statusObservedInsideFatalError.add(Triple(s.state, s.reason, s.circuitBreakerTripped))
                        }
                    }
                },
            )
            try {
                // Prime 4 consecutive failures (one short of tripping)
                repeat(4) { idx ->
                    engine.getCircuitBreaker().recordFailure(RuntimeException("prime_failure_$idx"))
                }
                assertFalse(engine.getCircuitBreaker().isOpen)
                assertEquals(4, engine.getCircuitBreaker().failureCount)
                assertTrue("no status emissions before trip", emittedStatuses.isEmpty())

                // Trigger synchronous 5th failure on Main Thread inside startCapture() -> register() -> throwingAct.window
                throwingAct.throwOnGetWindow = true
                val started = engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001b01",
                        throttleMs = 100L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = throwingAct,
                )

                assertFalse("startCapture must return false on re-entrant circuit breaker trip", started)
                assertTrue(engine.getCircuitBreaker().isOpen)

                val st = engine.getStatus()
                assertEquals("error", st.state)
                assertEquals("circuit_breaker_tripped", st.reason)
                assertTrue(st.circuitBreakerTripped)
                assertFalse(st.active)
                assertFalse(st.paused)

                // Verify strictly ONE emitted status snapshot: (error, circuit_breaker_tripped, true)
                assertEquals(
                    "must emit strictly ONE error/circuit_breaker_tripped snapshot (no clobbered error/null or active/null), got $emittedStatuses",
                    listOf(Triple("error", "circuit_breaker_tripped", true)),
                    emittedStatuses,
                )
                assertEquals(
                    "getStatus() inside onReplayError(fatal=true) must also be consistent error/circuit_breaker_tripped",
                    listOf(Triple("error", "circuit_breaker_tripped", true)),
                    statusObservedInsideFatalError,
                )

                // No ticker may have been scheduled
                tickCount.set(0)
                Shadows.shadowOf(Looper.getMainLooper()).idleFor(350L, TimeUnit.MILLISECONDS)
                assertEquals("0 ticks allowed after re-entrant CB trip during startCapture", 0, tickCount.get())

                // Subsequent calls while CB is ALREADY open must return false / no-op without clobbering or emitting duplicate statuses
                val restarted = engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(sessionId = "01941234-5678-7000-8000-000000001b02"),
                    initialActivity = hostAct,
                )
                assertFalse("startCapture while CB already open must return false", restarted)
                engine.pauseCapture("should_not_clobber")
                engine.resumeCapture()
                engine.setSessionContext(
                    AndroidReplayEngine.SessionContextUpdate(
                        sessionId = "01941234-5678-7000-8000-000000001b03",
                        windowId = RtrpConstants.ZERO_UUID,
                    ),
                )
                assertTrue(engine.stopCapture(isFinal = true))

                val stAfter = engine.getStatus()
                assertEquals("error", stAfter.state)
                assertEquals("circuit_breaker_tripped", stAfter.reason)
                assertTrue(stAfter.circuitBreakerTripped)
                assertEquals(
                    "operations on already-open CB must not emit duplicate or clobbered status snapshots",
                    listOf(Triple("error", "circuit_breaker_tripped", true)),
                    emittedStatuses,
                )
            } finally {
                throwingAct.throwOnGetWindow = false
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part B: Re-entrant 5th-error CB trip inside setSessionContext() -> flushChunksLocked(isFinal = true)
        run {
            val spoolDir = File(hostAct.cacheDir, "ratata_w10_fix2_ctx_cb_${System.nanoTime()}")
            val throwOnClock = AtomicBoolean(false)
            val fakeNowMs = 1766289600000L
            val emittedStatuses = ArrayList<Triple<String, String?, Boolean>>()
            val engine = AndroidReplayEngine(
                context = hostAct,
                spoolDir = spoolDir,
                clockMs = {
                    if (throwOnClock.get()) {
                        throw IllegalStateException("reentrant_5th_error_during_set_session_context_flush")
                    }
                    fakeNowMs
                },
                nanoClock = { 0L },
                mainHandler = null,
            )
            engine.setListener(
                object : AndroidReplayEngine.Listener {
                    override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) = Unit
                    override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                        emittedStatuses.add(Triple(status.state, status.reason, status.circuitBreakerTripped))
                    }
                    override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) = Unit
                },
            )
            try {
                val session1 = "01941234-5678-7000-8000-000000001b11"
                val session2 = "01941234-5678-7000-8000-000000001b12"
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = session1,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = hostAct,
                    ),
                )
                engine.recordCustomMarker("01941234-5678-7000-8000-000000001b1f", "buffered_before_ctx_trip")
                emittedStatuses.clear()

                // Prime 4 consecutive failures
                repeat(4) { idx ->
                    engine.getCircuitBreaker().recordFailure(RuntimeException("ctx_prime_$idx"))
                }
                assertFalse(engine.getCircuitBreaker().isOpen)

                // Switch session while clock throws 5th failure during prior-session flushChunksLocked(isFinal = true)
                throwOnClock.set(true)
                engine.setSessionContext(
                    AndroidReplayEngine.SessionContextUpdate(
                        sessionId = session2,
                        windowId = RtrpConstants.ZERO_UUID,
                    ),
                )
                throwOnClock.set(false)

                assertTrue(engine.getCircuitBreaker().isOpen)
                val st = engine.getStatus()
                assertEquals("error", st.state)
                assertEquals("circuit_breaker_tripped", st.reason)
                assertTrue(st.circuitBreakerTripped)
                assertEquals("failed session switch after CB trip must keep session1", session1, st.sessionId)
                assertEquals("0 chunks should be spooled when seal throws", 0, engine.drainSpool(10).size)
                assertEquals(
                    "re-entrant CB trip inside setSessionContext must emit strictly ONE error/circuit_breaker_tripped snapshot",
                    listOf(Triple("error", "circuit_breaker_tripped", true)),
                    emittedStatuses,
                )
            } finally {
                throwOnClock.set(false)
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun liveForegroundStaticScreenStartCaptureNullAndSetSessionContextCaptureForcedKeyframes() {
        val act1 = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root1 = LinearLayout(act1).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(act1).apply { text = "Static Foreground Screen" })
        }
        act1.setContentView(root1)
        act1.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        act1.window.decorView.layout(0, 0, 360, 800)

        val spoolDir = File(act1.cacheDir, "ratata_w11_static_kf_${System.nanoTime()}")
        val cap1 = AtomicInteger(0)
        var fakeClockMs = 1766289600000L
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = Handler(Looper.getMainLooper()),
            viewInspectorHook = { view -> if (view === root1) cap1.incrementAndGet() },
        )
        val looper = Shadows.shadowOf(Looper.getMainLooper())
        try {
            val s1 = "01941234-5678-7000-8000-000000001c01"
            val s2 = "01941234-5678-7000-8000-000000001c02"
            val s3 = "01941234-5678-7000-8000-000000001c03"
            val s4 = "01941234-5678-7000-8000-000000001c04"

            // 1. Start Session 1 on static live foreground act1 and let ticker capture + consume dirty flag
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = s1,
                        throttleMs = 100L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            looper.idleFor(150L, TimeUnit.MILLISECONDS)
            assertEquals("Session 1 must capture initial frame", 1, cap1.get())
            assertFalse("dirty flag must be false on static screen after initial capture", engine.getLifecycleTracker().dirty.get())

            // 2. startCapture(cfg2, null) on static live foreground screen MUST mark dirty=true and emit SessionMeta + Keyframe
            cap1.set(0)
            fakeClockMs += 500L
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = s2,
                        throttleMs = 100L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = null,
                ),
            )
            assertTrue("startCapture(cfg2, null) on live foreground must mark dirty=true", engine.getLifecycleTracker().dirty.get())
            looper.idleFor(350L, TimeUnit.MILLISECONDS)
            assertEquals("Session 2 must capture on static screen after startCapture(cfg2, null)", 1, cap1.get())
            assertFalse("dirty flag must be consumed after Session 2 capture", engine.getLifecycleTracker().dirty.get())

            assertEquals(1, engine.flushChunks(isFinal = false))
            val s2Chunk = engine.drainSpool(10).single()
            val s2Decoded = RtrpCodec.decodeChunk(s2Chunk.payload)
            assertEquals(s2, s2Decoded.header.sessionId)
            val s2Records = (s2Decoded.payload as RtrpPayload.Mobile).records
            assertTrue("Session 2 chunk must include SessionMeta", s2Records.any { it.payload is RecordPayload.SessionMeta })
            assertTrue("Session 2 chunk must include initial Keyframe", s2Records.any { it.payload is RecordPayload.Keyframe })
            engine.ackSpoolChunk(s2Chunk.chunkId)

            // 3. setSessionContext(s3) on static live foreground screen MUST mark dirty=true and emit forced Keyframe
            cap1.set(0)
            fakeClockMs += 500L
            engine.setSessionContext(
                AndroidReplayEngine.SessionContextUpdate(
                    sessionId = s3,
                    windowId = RtrpConstants.ZERO_UUID,
                    initialChunkSeq = 0L,
                ),
            )
            assertTrue("setSessionContext(s3) on active live foreground must mark dirty=true", engine.getLifecycleTracker().dirty.get())
            looper.idleFor(350L, TimeUnit.MILLISECONDS)
            assertEquals("Session 3 must capture forced Keyframe on static screen", 1, cap1.get())
            assertFalse(engine.getLifecycleTracker().dirty.get())

            assertEquals(1, engine.flushChunks(isFinal = false))
            val s3Chunk = engine.drainSpool(10).single()
            val s3Decoded = RtrpCodec.decodeChunk(s3Chunk.payload)
            assertEquals(s3, s3Decoded.header.sessionId)
            val s3Records = (s3Decoded.payload as RtrpPayload.Mobile).records
            assertTrue("Session 3 chunk must include SessionMeta", s3Records.any { it.payload is RecordPayload.SessionMeta })
            assertTrue("Session 3 chunk must include forced Keyframe", s3Records.any { it.payload is RecordPayload.Keyframe })
            engine.ackSpoolChunk(s3Chunk.chunkId)

            // 4. pauseCapture("user") -> setSessionContext(s4) -> resumeCapture() on static screen MUST emit Session 4 Keyframe
            cap1.set(0)
            fakeClockMs += 500L
            engine.pauseCapture("user")
            assertEquals("paused", engine.getStatus().state)
            engine.setSessionContext(
                AndroidReplayEngine.SessionContextUpdate(
                    sessionId = s4,
                    windowId = RtrpConstants.ZERO_UUID,
                    initialChunkSeq = 0L,
                ),
            )
            // Drain any sealed prior-session chunk (containing PAUSED lifecycle event) before resuming Session 4
            engine.drainSpool(10).forEach { engine.ackSpoolChunk(it.chunkId) }
            assertFalse("must not capture while paused", engine.getLifecycleTracker().dirty.get())
            looper.idleFor(250L, TimeUnit.MILLISECONDS)
            assertEquals(0, cap1.get())

            engine.resumeCapture()
            assertEquals("active", engine.getStatus().state)
            assertTrue("resumeCapture() with !sessionMetaEmitted on live screen must mark dirty=true", engine.getLifecycleTracker().dirty.get())
            looper.idleFor(350L, TimeUnit.MILLISECONDS)
            assertEquals("Session 4 must capture forced Keyframe after pause->setSessionContext->resume", 1, cap1.get())

            assertEquals(1, engine.flushChunks(isFinal = true))
            val s4Chunk = engine.drainSpool(10).single()
            val s4Decoded = RtrpCodec.decodeChunk(s4Chunk.payload)
            assertEquals(s4, s4Decoded.header.sessionId)
            val s4Records = (s4Decoded.payload as RtrpPayload.Mobile).records
            assertTrue("Session 4 chunk must include SessionMeta", s4Records.any { it.payload is RecordPayload.SessionMeta })
            assertTrue("Session 4 chunk must include forced Keyframe", s4Records.any { it.payload is RecordPayload.Keyframe })
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun destroyedActivityNeverCapturedAcrossSilentDestroyNonApplicationContextAndMidRotationDetachesDrawListener() {
        val looper = Shadows.shadowOf(Looper.getMainLooper())

        // Part A: Non-Application ContextWrapper: startCapture(cfg1, act1) -> destroy act1 ->
        // startCapture(cfg2, null) AND startCapture(cfg2, destroyedAct2) -> 0 captures, currentActivity == null
        run {
            val act1Controller = Robolectric.buildActivity(Activity::class.java).setup()
            val act1 = act1Controller.get()
            val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "NonApp Act1" }) }
            act1.setContentView(root1)
            act1.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act1.window.decorView.layout(0, 0, 360, 800)

            val act2Controller = Robolectric.buildActivity(Activity::class.java).setup()
            val destroyedAct2 = act2Controller.get()
            destroyedAct2.setContentView(FrameLayout(destroyedAct2))
            act2Controller.pause().stop().destroy()
            assertTrue(destroyedAct2.isDestroyed)

            val nonAppContext = object : ContextWrapper(act1.applicationContext) {
                override fun getApplicationContext(): Context = this
            }
            assertNull("nonAppContext.applicationContext must not be an Application", nonAppContext.applicationContext as? android.app.Application)

            val spoolDir = File(act1.cacheDir, "ratata_w11_nonapp_${System.nanoTime()}")
            val cap1 = AtomicInteger(0)
            val engine = AndroidReplayEngine(
                context = nonAppContext,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
                viewInspectorHook = { view -> if (view === root1) cap1.incrementAndGet() },
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d01",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )
                assertSame(act1, engine.getLifecycleTracker().currentActivity)

                // Destroy act1 (no Application.ActivityLifecycleCallbacks registered in non-Application mode)
                act1Controller.pause().stop().destroy()
                assertTrue(act1.isDestroyed)
                assertNull("currentActivity must filter destroyed Activity immediately", engine.getLifecycleTracker().currentActivity)

                // startCapture(cfg2, null) must clear destroyed act1, detach OnDrawListener, and capture 0 frames
                cap1.set(0)
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d02",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = null,
                    ),
                )
                assertNull(engine.getLifecycleTracker().currentActivity)
                assertFalse(engine.getLifecycleTracker().dirty.get())
                looper.idleFor(250L, TimeUnit.MILLISECONDS)
                assertEquals("non-Application startCapture(cfg2, null) must capture 0 frames of destroyed act1", 0, cap1.get())

                act1.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertFalse("OnDrawListener must be detached from destroyed act1", engine.getLifecycleTracker().dirty.get())

                // startCapture(cfg2, destroyedAct2) must also keep currentActivity == null and capture 0 frames
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d03",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = destroyedAct2,
                    ),
                )
                assertNull(engine.getLifecycleTracker().currentActivity)
                assertFalse(engine.getLifecycleTracker().dirty.get())
                looper.idleFor(250L, TimeUnit.MILLISECONDS)
                assertEquals("non-Application startCapture(cfg2, destroyedAct2) must capture 0 frames", 0, cap1.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part B: Silent destroy of act1 (without onActivityPaused/Stopped/Destroyed) while ACTIVE & dirty == true ->
        // engine stays ACTIVE with spooledChunks == 0, currentActivity == null, onConfigurationChanged emits 0 records,
        // live active ticker captures 0 frames, direct captureFrameNow returns false (killing AndroidReplayEngine isDestroyed mutations!),
        // and markDirtyIfLive refuses to re-arm dirty.
        run {
            val act1Controller = Robolectric.buildActivity(SilentlyDestroyableActivity::class.java).setup()
            val act1 = act1Controller.get()
            val root1 = LinearLayout(act1).apply { addView(TextView(act1).apply { text = "Silent Destroy Act1" }) }
            act1.setContentView(root1)
            act1.window.decorView.measure(
                View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
            )
            act1.window.decorView.layout(0, 0, 360, 800)

            val spoolDir = File(act1.cacheDir, "ratata_w11_silent_destroy_${System.nanoTime()}")
            val cap1 = AtomicInteger(0)
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
                viewInspectorHook = { view -> if (view === root1) cap1.incrementAndGet() },
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d04",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )
                val tracker = engine.getLifecycleTracker()
                assertSame(act1, tracker.currentActivity)
                assertTrue("dirty flag is true before silent destroy", tracker.dirty.get())

                // Silently mark act1 destroyed WITHOUT dispatching onActivityPaused/Stopped/Destroyed
                act1.simulatedDestroyed = true
                assertTrue("act1.isDestroyed must be true", act1.isDestroyed)

                // Mandatory non-vacuity preconditions: engine MUST still be ACTIVE with dirty == true and 0 spooled chunks
                assertEquals("engine MUST remain active (no lifecycle callbacks fired)", "active", engine.getStatus().state)
                assertTrue("engine.active must be true", engine.getStatus().active)
                assertTrue("dirty flag MUST remain true before live ticker runs", tracker.dirty.get())
                assertEquals("spooledChunks MUST be 0 (no background pause flush)", 0, engine.getStatus().spooledChunks)
                assertEquals("bufferedRecords MUST be 0 before assertions", 0, engine.getStatus().bufferedRecords)

                // 1. currentActivity & onConfigurationChanged guards (ActivityLifecycleTracker.kt:67, 683)
                assertNull("currentActivity must return null for silently destroyed act1", tracker.currentActivity)
                tracker.onConfigurationChanged(Configuration(act1.resources.configuration))
                assertEquals("onConfigurationChanged must emit 0 records for silently destroyed act1", 0, engine.getStatus().bufferedRecords)

                // 2. Live active ticker must skip silently destroyed act1 and capture 0 frames
                looper.idleFor(250L, TimeUnit.MILLISECONDS)
                assertEquals("engine must remain active during live ticker", "active", engine.getStatus().state)
                assertEquals("live active ticker must capture 0 frames for silently destroyed act1", 0, cap1.get())
                assertEquals("bufferedRecords must remain 0 after live ticker ticks", 0, engine.getStatus().bufferedRecords)
                assertTrue("dirty flag must stay unconsumed when destroyed activity is skipped", tracker.dirty.get())

                // 3. Direct captureFrameNow(destroyedAct) while ACTIVE must return false (kills AndroidReplayEngine isDestroyed mutations!)
                assertEquals("engine must STILL be active before direct captureFrameNow", "active", engine.getStatus().state)
                assertFalse("direct captureFrameNow(destroyedAct) while ACTIVE must return false", engine.captureFrameNow(act1))
                assertEquals("direct captureFrameNow(destroyedAct) must invoke extractor 0 times", 0, cap1.get())
                assertEquals("bufferedRecords must remain 0 after direct captureFrameNow", 0, engine.getStatus().bufferedRecords)
                assertEquals("spooledChunks must remain 0", 0, engine.getStatus().spooledChunks)
                assertEquals("consecutiveErrors must be 0", 0, engine.getStatus().consecutiveErrors)

                // 4. markDirtyIfLive guard (ActivityLifecycleTracker.kt:193) must NOT re-arm dirty for destroyed act1
                tracker.dirty.set(false)
                tracker.markDirtyIfLive()
                assertFalse("markDirtyIfLive must NOT set dirty for silently destroyed act1", tracker.dirty.get())
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part C: Mid-rotation onActivityPaused(act2) -> onActivityStopped(act2) (actChanging == true) ->
        // startCapture(cfg2, null) -> onActivityDestroyed(act2) -> OnDrawListener MUST be detached (zero leak!)
        run {
            val act2Controller = Robolectric.buildActivity(RotatingTestActivity::class.java).setup()
            val act2 = act2Controller.get()
            act2.setContentView(FrameLayout(act2))

            val spoolDir = File(act2.cacheDir, "ratata_w11_midrot_draw_${System.nanoTime()}")
            val engine = AndroidReplayEngine(
                context = act2,
                spoolDir = spoolDir,
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d05",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act2,
                    ),
                )
                val tracker = engine.getLifecycleTracker()
                assertTrue(tracker.consumeDirtyFlag())
                act2.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertTrue("OnDrawListener must initially be attached to act2", tracker.dirty.get())

                // Begin rotation on act2
                act2.simulatedConfigChange = true
                tracker.onActivityPaused(act2)
                tracker.onActivityStopped(act2)

                // Mid-rotation startCapture(cfg2, null) followed by onActivityDestroyed(act2)
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001d06",
                            throttleMs = 100L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = null,
                    ),
                )
                assertNull(tracker.currentActivity)
                tracker.onActivityDestroyed(act2)

                tracker.dirty.set(false)
                act2.window.decorView.viewTreeObserver.dispatchOnDraw()
                assertFalse(
                    "OnDrawListener must be detached after mid-rotation startCapture(cfg2, null) + onActivityDestroyed(act2)",
                    tracker.dirty.get(),
                )
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun nonApplicationLiveReplacementInertsDestroyedActivityCallbackAndIsolatesSession2Touches() {
        val act1Controller = Robolectric.buildActivity(Activity::class.java).setup()
        val act1 = act1Controller.get()
        act1.setContentView(FrameLayout(act1))

        val act2Controller = Robolectric.buildActivity(Activity::class.java).setup()
        val liveAct2 = act2Controller.get()
        liveAct2.setContentView(FrameLayout(liveAct2))

        val act3Controller = Robolectric.buildActivity(Activity::class.java).setup()
        val liveAct3 = act3Controller.get()
        liveAct3.setContentView(FrameLayout(liveAct3))

        val nonAppContext = object : ContextWrapper(act1.applicationContext) {
            override fun getApplicationContext(): Context = this
        }
        assertNull(
            "nonAppContext.applicationContext must not be an Application",
            nonAppContext.applicationContext as? android.app.Application,
        )

        val spoolDir = File(act1.cacheDir, "ratata_w12_nonapp_replace_${System.nanoTime()}")
        var fakeClockMs = 10_000L
        val engine = AndroidReplayEngine(
            context = nonAppContext,
            spoolDir = spoolDir,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = Handler(Looper.getMainLooper()),
        )
        try {
            val s1 = "01941234-5678-7000-8000-000000001e01"
            val s2 = "01941234-5678-7000-8000-000000001e02"

            // Sub-case 1: probeW11_2a Part 2 — non-Application startCapture(cfg1, act1) -> destroy act1 ->
            // startCapture(cfg2, liveAct2) MUST eagerly inert cb1 BEFORE any touch arrives.
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = s1,
                        throttleMs = 60_000L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            val tracker = engine.getLifecycleTracker()
            val cb1 = act1.window.callback as FixedWindowCallback
            assertFalse("precondition: cb1 must be active while act1 is live", cb1.inertMode)

            act1Controller.pause().stop().destroy()
            assertTrue("act1 must be destroyed", act1.isDestroyed)
            assertFalse("precondition: cb1 must NOT yet be inert before startCapture(cfg2, liveAct2)", cb1.inertMode)

            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = s2,
                        throttleMs = 60_000L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = liveAct2,
                ),
            )
            assertTrue("cb1 MUST be eagerly inerted by syncDetachedActivity(liveAct2) BEFORE any touch", cb1.inertMode)
            val cb2 = liveAct2.window.callback as FixedWindowCallback
            assertFalse("cb2 must be active on liveAct2", cb2.inertMode)
            assertSame(liveAct2, tracker.currentActivity)
            assertEquals(0, engine.getStatus().bufferedRecords)

            // Synthetic tap on destroyed act1 must inject 0 buffered records into Session 2
            val down1 = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 50f, 60f, 0)
            act1.window.callback.dispatchTouchEvent(down1)
            down1.recycle()
            fakeClockMs += 40L
            val up1 = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 50f, 60f, 0)
            act1.window.callback.dispatchTouchEvent(up1)
            up1.recycle()
            assertEquals("destroyed act1 tap must produce 0 buffered records", 0, engine.getStatus().bufferedRecords)

            // Verify act1's OnDrawListener is detached
            tracker.consumeDirtyFlag()
            assertFalse(tracker.dirty.get())
            act1.window.decorView.viewTreeObserver.dispatchOnDraw()
            assertFalse("OnDrawListener must be detached from destroyed act1", tracker.dirty.get())

            // Positive liveness: synthetic tap on liveAct2 produces Session 2 RTRP TouchEvent records with liveAct2 coords
            val density2 = liveAct2.resources.displayMetrics.density.let { if (it.isFinite() && it > 0f) it else 1f }
            val expectedX2 = Math.round(180f / density2)
            val expectedY2 = Math.round(260f / density2)
            fakeClockMs += 100L
            val down2 = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 180f, 260f, 0)
            liveAct2.window.callback.dispatchTouchEvent(down2)
            down2.recycle()
            fakeClockMs += 40L
            val up2 = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 180f, 260f, 0)
            liveAct2.window.callback.dispatchTouchEvent(up2)
            up2.recycle()

            assertEquals(1, engine.flushChunks(isFinal = true))
            val s2Chunk = engine.drainSpool(10).single()
            val s2Decoded = RtrpCodec.decodeChunk(s2Chunk.payload)
            assertEquals(s2, s2Decoded.header.sessionId)
            val touches = (s2Decoded.payload as RtrpPayload.Mobile).records
                .mapNotNull { it.payload as? RecordPayload.TouchEvent }
            assertEquals(listOf(TouchPhase.DOWN, TouchPhase.UP, TouchPhase.TAP), touches.map { it.phase })
            assertTrue("all touches must have liveAct2 xDp=$expectedX2", touches.all { it.xDp == expectedX2 })
            assertTrue("all touches must have liveAct2 yDp=$expectedY2", touches.all { it.yDp == expectedY2 })
            engine.ackSpoolChunk(s2Chunk.chunkId)

            // Sub-case 2: attachToActivity(liveAct3) eager pruning after liveAct2 is destroyed
            act2Controller.pause().stop().destroy()
            assertTrue("liveAct2 must be destroyed", liveAct2.isDestroyed)
            assertFalse("precondition: cb2 must NOT yet be inert before attachToActivity(liveAct3)", cb2.inertMode)

            tracker.attachToActivity(liveAct3)
            assertTrue("attachToActivity(liveAct3) MUST eagerly inert destroyed cb2 BEFORE any touch", cb2.inertMode)
            val cb3 = liveAct3.window.callback as FixedWindowCallback
            assertFalse("cb3 must be active on liveAct3", cb3.inertMode)
            assertSame(liveAct3, tracker.currentActivity)

            fakeClockMs += 100L
            val downDestroyed2 = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 75f, 85f, 0)
            liveAct2.window.callback.dispatchTouchEvent(downDestroyed2)
            downDestroyed2.recycle()
            assertEquals("destroyed liveAct2 touch must inject 0 records", 0, engine.getStatus().bufferedRecords)
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun appModeStoppedThenSilentlyDestroyedActivityCallbackInertOnRegisterNullAndSetSessionContext() {
        // Sub-case 1: probeW11_2d — mid-rotation actChanging == true empties startedActivitySet ->
        // silent destroy (no onActivityDestroyed) -> startCapture(cfg2, null) MUST eagerly inert cb1 BEFORE any touch.
        run {
            val act1Controller = Robolectric.buildActivity(SilentlyDestroyableActivity::class.java).setup()
            val act1 = act1Controller.get()
            act1.setContentView(FrameLayout(act1))

            val spoolDir = File(act1.cacheDir, "ratata_w12_rot_stop_destroy_${System.nanoTime()}")
            var fakeClockMs = 20_000L
            val engine = AndroidReplayEngine(
                context = act1,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e11",
                            throttleMs = 60_000L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act1,
                    ),
                )
                val tracker = engine.getLifecycleTracker()
                val cb1 = act1.window.callback as FixedWindowCallback
                assertFalse("precondition: cb1 active after startCapture", cb1.inertMode)

                // Mid-rotation stop empties startedActivitySet while keeping engine ACTIVE
                act1.simulatedConfigChange = true
                tracker.onActivityPaused(act1)
                tracker.onActivityStopped(act1)
                assertEquals("engine must stay active across rotation stop", "active", engine.getStatus().state)

                // Silently destroy act1 WITHOUT dispatching onActivityDestroyed
                act1.simulatedDestroyed = true
                assertTrue(act1.isDestroyed)
                assertFalse("precondition: cb1 must NOT yet be inert before startCapture(cfg2, null)", cb1.inertMode)

                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e12",
                            throttleMs = 60_000L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = null,
                    ),
                )
                // Assert BEFORE any touch!
                assertTrue(
                    "register(app, null) MUST eagerly inert cb1 even after onActivityStopped emptied startedActivitySet",
                    cb1.inertMode,
                )
                assertEquals("active", engine.getStatus().state)
                assertNull(tracker.currentActivity)
                // Drain prior session chunk (containing ViewportEvents from rotation)
                engine.drainSpool(10).forEach { engine.ackSpoolChunk(it.chunkId) }
                assertEquals(0, engine.getStatus().bufferedRecords)

                // Synthetic tap on destroyed act1 must inject 0 records into Session 2
                val down = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 90f, 110f, 0)
                act1.window.callback.dispatchTouchEvent(down)
                down.recycle()
                fakeClockMs += 40L
                val up = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 90f, 110f, 0)
                act1.window.callback.dispatchTouchEvent(up)
                up.recycle()
                assertEquals("destroyed act1 tap must inject 0 records", 0, engine.getStatus().bufferedRecords)
                assertEquals(0, engine.flushChunks(isFinal = false))
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Sub-case 2: normal background stop (actChanging == false) + silent destroy + startCapture(cfg2, null) ->
        // MUST eagerly inert cb2 BEFORE any touch.
        run {
            val act2Controller = Robolectric.buildActivity(SilentlyDestroyableActivity::class.java).setup()
            val act2 = act2Controller.get()
            act2.setContentView(FrameLayout(act2))

            val spoolDir = File(act2.cacheDir, "ratata_w12_bg_stop_destroy_${System.nanoTime()}")
            var fakeClockMs = 25_000L
            val engine = AndroidReplayEngine(
                context = act2,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e13",
                            throttleMs = 60_000L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act2,
                    ),
                )
                val tracker = engine.getLifecycleTracker()
                val cb2 = act2.window.callback as FixedWindowCallback
                assertFalse("precondition: cb2 active after startCapture", cb2.inertMode)

                act2.simulatedConfigChange = false
                tracker.onActivityPaused(act2)
                tracker.onActivityStopped(act2)
                assertEquals("paused", engine.getStatus().state)
                engine.drainSpool(10).forEach { engine.ackSpoolChunk(it.chunkId) }

                act2.simulatedDestroyed = true
                assertTrue(act2.isDestroyed)
                assertFalse("precondition: cb2 must NOT yet be inert before startCapture(cfg2, null)", cb2.inertMode)

                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e14",
                            throttleMs = 60_000L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = null,
                    ),
                )
                assertTrue(
                    "register(app, null) after normal background stop + silent destroy MUST eagerly inert cb2 BEFORE any touch",
                    cb2.inertMode,
                )
                assertEquals("active", engine.getStatus().state)
                assertNull(tracker.currentActivity)
                assertEquals(0, engine.getStatus().bufferedRecords)

                val down = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 90f, 110f, 0)
                act2.window.callback.dispatchTouchEvent(down)
                down.recycle()
                fakeClockMs += 40L
                val up = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 90f, 110f, 0)
                act2.window.callback.dispatchTouchEvent(up)
                up.recycle()
                assertEquals("destroyed act2 tap must inject 0 records", 0, engine.getStatus().bufferedRecords)
                assertEquals(0, engine.flushChunks(isFinal = false))
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Sub-case 3: setSessionContext / markDirtyIfLive eager pruning of silently destroyed act3
        run {
            val act3Controller = Robolectric.buildActivity(SilentlyDestroyableActivity::class.java).setup()
            val act3 = act3Controller.get()
            act3.setContentView(FrameLayout(act3))

            val spoolDir = File(act3.cacheDir, "ratata_w12_ctx_destroy_${System.nanoTime()}")
            var fakeClockMs = 28_000L
            val engine = AndroidReplayEngine(
                context = act3,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = Handler(Looper.getMainLooper()),
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e15",
                            throttleMs = 60_000L,
                            flushIntervalMs = 60_000L,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = act3,
                    ),
                )
                val cb3 = act3.window.callback as FixedWindowCallback
                assertFalse("precondition: cb3 active after startCapture", cb3.inertMode)

                act3.simulatedDestroyed = true
                assertTrue(act3.isDestroyed)
                assertFalse("precondition: cb3 must NOT yet be inert before setSessionContext", cb3.inertMode)

                engine.setSessionContext(
                    AndroidReplayEngine.SessionContextUpdate(
                        sessionId = "01941234-5678-7000-8000-000000001e16",
                        windowId = RtrpConstants.ZERO_UUID,
                        initialChunkSeq = 0L,
                    ),
                )
                assertTrue("setSessionContext/markDirtyIfLive MUST eagerly inert cb3 BEFORE any touch", cb3.inertMode)
                assertEquals(0, engine.getStatus().bufferedRecords)

                val down = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 60f, 80f, 0)
                act3.window.callback.dispatchTouchEvent(down)
                down.recycle()
                fakeClockMs += 40L
                val up = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 60f, 80f, 0)
                act3.window.callback.dispatchTouchEvent(up)
                up.recycle()
                assertEquals("destroyed act3 tap must inject 0 records", 0, engine.getStatus().bufferedRecords)
                assertEquals(0, engine.flushChunks(isFinal = false))
            } finally {
                engine.stopCapture(isFinal = false)
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun silentDestroyImmediateTouchBeforeLifecycleSyncAutoInertsCallbackAndInjectsZeroEvents() {
        val act1Controller = Robolectric.buildActivity(SilentlyDestroyableActivity::class.java).setup()
        val act1 = act1Controller.get()
        act1.setContentView(FrameLayout(act1))

        val spoolDir = File(act1.cacheDir, "ratata_w12_silent_touch_${System.nanoTime()}")
        var fakeClockMs = 30_000L
        val engine = AndroidReplayEngine(
            context = act1,
            spoolDir = spoolDir,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = Handler(Looper.getMainLooper()),
        )
        try {
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000001f01",
                        throttleMs = 60_000L,
                        flushIntervalMs = 60_000L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = act1,
                ),
            )
            val cb1 = act1.window.callback as FixedWindowCallback
            var thirdPartyHits = 0
            val thirdPartyCb = object : Window.Callback by cb1 {
                override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
                    thirdPartyHits++
                    return cb1.dispatchTouchEvent(event)
                }
            }
            act1.window.callback = thirdPartyCb

            // Silently destroy act1 WITHOUT calling register/syncDetachedActivity/attachToActivity/setSessionContext/onActivityDestroyed
            act1.simulatedDestroyed = true
            assertTrue(act1.isDestroyed)

            // Mandatory preconditions
            assertEquals("engine must remain active", "active", engine.getStatus().state)
            assertFalse("precondition: cb1 must NOT yet be inert before immediate touch", cb1.inertMode)
            assertEquals(0, engine.getStatus().bufferedRecords)

            // Dispatch synthetic tap through stacked third-party wrapper
            val down = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 120f, 240f, 0)
            act1.window.callback.dispatchTouchEvent(down)
            down.recycle()
            assertTrue("first touch on silently-destroyed act1 must auto-inert cb1", cb1.inertMode)

            fakeClockMs += 40L
            val up = MotionEvent.obtain(fakeClockMs - 40L, fakeClockMs, MotionEvent.ACTION_UP, 120f, 240f, 0)
            act1.window.callback.dispatchTouchEvent(up)
            up.recycle()

            assertTrue("cb1 must remain inert", cb1.inertMode)
            assertEquals("third-party wrapper chain must still receive both events", 2, thirdPartyHits)
            assertEquals("0 TouchEvents may be injected into active engine", 0, engine.getStatus().bufferedRecords)
            assertEquals(0, engine.flushChunks(isFinal = false))
            assertEquals(0, engine.getStatus().consecutiveErrors)

            // Verify reactivate() cannot resurrect callback bound to destroyed Activity
            cb1.reactivate()
            assertTrue("reactivate() must NOT reactivate callback bound to destroyed Activity", cb1.inertMode)

            fakeClockMs += 40L
            val downAfter = MotionEvent.obtain(fakeClockMs, fakeClockMs, MotionEvent.ACTION_DOWN, 130f, 250f, 0)
            act1.window.callback.dispatchTouchEvent(downAfter)
            downAfter.recycle()
            assertEquals("third-party wrapper chain must receive 3rd event", 3, thirdPartyHits)
            assertEquals("0 TouchEvents injected after reactivate() attempt", 0, engine.getStatus().bufferedRecords)
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }
}
