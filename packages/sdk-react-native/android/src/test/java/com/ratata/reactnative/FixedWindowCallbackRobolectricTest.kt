package com.ratata.reactnative

import android.app.Activity
import android.view.MotionEvent
import android.view.Window
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.SwipeDirection
import com.ratata.replay.core.TouchPhase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.lang.ref.WeakReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class FixedWindowCallbackRobolectricTest {

    @Test
    fun capturesTapSwipeAndThrottledMovesInDpCoordinates() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val captured = ArrayList<RecordPayload.TouchEvent>()
        var fakeTimeMs = 1_000L

        val cb = FixedWindowCallback(
            delegate = activity.window.callback,
            densityProvider = { 2.0f },
            clockMs = { fakeTimeMs },
            onTouch = { _, ev -> captured.add(ev) },
            moveThrottleMs = 50L,
        )

        // Tap at (200px, 400px) with density 2.0 => (100dp, 200dp)
        val down = MotionEvent.obtain(1000L, 1000L, MotionEvent.ACTION_DOWN, 200f, 400f, 0)
        cb.dispatchTouchEvent(down)
        down.recycle()

        fakeTimeMs = 1_080L
        val up = MotionEvent.obtain(1000L, 1080L, MotionEvent.ACTION_UP, 202f, 402f, 0)
        cb.dispatchTouchEvent(up)
        up.recycle()

        assertEquals(listOf(TouchPhase.DOWN, TouchPhase.UP, TouchPhase.TAP), captured.map { it.phase })
        assertEquals(100, captured[0].xDp)
        assertEquals(200, captured[0].yDp)

        // Swipe left: (600px, 400px) -> (100px, 400px) => (300dp -> 50dp)
        captured.clear()
        fakeTimeMs = 2_000L
        val sDown = MotionEvent.obtain(2000L, 2000L, MotionEvent.ACTION_DOWN, 600f, 400f, 0)
        cb.dispatchTouchEvent(sDown)
        sDown.recycle()

        // Unthrottled move at +20ms should be dropped; move at +60ms should emit
        fakeTimeMs = 2_020L
        val m1 = MotionEvent.obtain(2000L, 2020L, MotionEvent.ACTION_MOVE, 400f, 400f, 0)
        cb.dispatchTouchEvent(m1)
        m1.recycle()

        fakeTimeMs = 2_060L
        val m2 = MotionEvent.obtain(2000L, 2060L, MotionEvent.ACTION_MOVE, 300f, 400f, 0)
        cb.dispatchTouchEvent(m2)
        m2.recycle()

        fakeTimeMs = 2_120L
        val sUp = MotionEvent.obtain(2000L, 2120L, MotionEvent.ACTION_UP, 100f, 400f, 0)
        cb.dispatchTouchEvent(sUp)
        sUp.recycle()

        assertEquals(listOf(TouchPhase.DOWN, TouchPhase.MOVE, TouchPhase.UP, TouchPhase.SWIPE), captured.map { it.phase })
        val swipe = captured.last().swipe
        assertNotNull(swipe)
        assertEquals(50, swipe!!.endXDp)
        assertEquals(200, swipe.endYDp)
        assertEquals(SwipeDirection.LEFT, swipe.direction)
    }

    @Test
    fun inertModePreservesStackedThirdPartySdkCallbacksAndIsolatesErrors() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val origDelegate = activity.window.callback
        val ratataEvents = ArrayList<RecordPayload.TouchEvent>()
        var thirdPartySawTouch = 0
        var errorCount = 0

        val ratataCb = FixedWindowCallback(
            delegate = origDelegate,
            densityProvider = { 1.0f },
            onTouch = { _, ev ->
                if (ev.xDp == 999) throw IllegalStateException("simulated touch error")
                ratataEvents.add(ev)
            },
            onError = { errorCount++ },
        )

        // Stack a third-party SDK callback ON TOP of Ratata's callback
        val thirdPartyCb = object : Window.Callback by ratataCb {
            override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
                thirdPartySawTouch++
                return ratataCb.dispatchTouchEvent(event)
            }
        }
        activity.window.callback = thirdPartyCb

        // Error inside onTouch is isolated and never crashes dispatch
        val badEvent = MotionEvent.obtain(10L, 10L, MotionEvent.ACTION_DOWN, 999f, 10f, 0)
        thirdPartyCb.dispatchTouchEvent(badEvent)
        badEvent.recycle()
        assertEquals(1, errorCount)
        assertEquals(1, thirdPartySawTouch)

        // Switching Ratata to inert() stops recording while keeping thirdPartyCb completely intact!
        ratataCb.inert()
        assertTrue(ratataCb.inertMode)
        val afterInert = MotionEvent.obtain(20L, 20L, MotionEvent.ACTION_DOWN, 50f, 50f, 0)
        activity.window.callback.dispatchTouchEvent(afterInert)
        afterInert.recycle()

        assertEquals(2, thirdPartySawTouch)
        assertTrue(ratataEvents.isEmpty())

        ratataCb.reactivate()
        assertFalse(ratataCb.inertMode)
    }

    @Test
    fun destroyedBoundActivityAutoInertsOnDispatchPreservesDelegateChainAndBlocksReactivate() {
        val controller = Robolectric.buildActivity(Activity::class.java).setup()
        val activity = controller.get()
        val origDelegate = activity.window.callback
        val captured = ArrayList<RecordPayload.TouchEvent>()
        var fakeTimeMs = 5_000L
        var thirdPartySawTouch = 0

        val cb = FixedWindowCallback(
            delegate = origDelegate,
            densityProvider = { 1.0f },
            clockMs = { fakeTimeMs },
            onTouch = { _, ev -> captured.add(ev) },
            activityRef = WeakReference(activity),
        )

        val thirdPartyCb = object : Window.Callback by cb {
            override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
                thirdPartySawTouch++
                return cb.dispatchTouchEvent(event)
            }
        }
        activity.window.callback = thirdPartyCb

        // Dispatch ACTION_DOWN while Activity is live
        val down = MotionEvent.obtain(5_000L, 5_000L, MotionEvent.ACTION_DOWN, 100f, 150f, 0)
        activity.window.callback.dispatchTouchEvent(down)
        down.recycle()
        assertEquals(1, captured.size)
        assertEquals(TouchPhase.DOWN, captured[0].phase)
        assertEquals(1, thirdPartySawTouch)
        assertFalse(cb.inertMode)

        // Destroy Activity mid-gesture and dispatch ACTION_UP
        controller.pause().stop().destroy()
        assertTrue(activity.isDestroyed)
        assertFalse("precondition: cb not yet inert before next touch", cb.inertMode)

        fakeTimeMs = 5_060L
        val up = MotionEvent.obtain(5_000L, 5_060L, MotionEvent.ACTION_UP, 100f, 150f, 0)
        activity.window.callback.dispatchTouchEvent(up)
        up.recycle()

        assertTrue("ACTION_UP on destroyed Activity must auto-inert cb", cb.inertMode)
        assertEquals("no UP/TAP/SWIPE may be emitted after destroy", 1, captured.size)
        assertEquals("delegate/third-party chain must stay intact", 2, thirdPartySawTouch)

        // reactivate() must refuse to reactivate callback bound to a destroyed Activity
        cb.reactivate()
        assertTrue("reactivate() must keep callback inert when bound Activity is destroyed", cb.inertMode)

        fakeTimeMs = 5_100L
        val downAfter = MotionEvent.obtain(5_100L, 5_100L, MotionEvent.ACTION_DOWN, 200f, 250f, 0)
        activity.window.callback.dispatchTouchEvent(downAfter)
        downAfter.recycle()
        assertEquals("0 new events after failed reactivate", 1, captured.size)
        assertEquals("third-party chain must continue receiving touches", 3, thirdPartySawTouch)
    }
}
