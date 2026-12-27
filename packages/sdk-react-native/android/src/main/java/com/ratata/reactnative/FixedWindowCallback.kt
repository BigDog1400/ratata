package com.ratata.reactnative

import android.app.Activity
import android.os.Build
import android.view.ActionMode
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.SearchEvent
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.SwipeDetails
import com.ratata.replay.core.SwipeDirection
import com.ratata.replay.core.TouchPhase
import java.lang.ref.WeakReference
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Crash-isolated [Window.Callback] delegate capturing logical-dp touch gestures (`0x03 TouchEvent`)
 * without ever reading view text or clobbering stacked third-party SDK callbacks.
 *
 * Calling [inert] switches this callback into pure pass-through mode so uninstalling replay never
 * overwrites a callback installed on top of us by Sentry, Firebase, or React Native DevMenu.
 */
class FixedWindowCallback(
    val delegate: Window.Callback,
    private val densityProvider: () -> Float,
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val onTouch: (Long, RecordPayload.TouchEvent) -> Unit,
    private val onError: ((Throwable) -> Unit)? = null,
    private val moveThrottleMs: Long = DEFAULT_MOVE_THROTTLE_MS,
    private val ownerRef: WeakReference<Any>? = null,
    private val activityRef: WeakReference<Activity>? = null,
) : Window.Callback {

    companion object {
        const val DEFAULT_MOVE_THROTTLE_MS: Long = 50L
        const val TAP_SLOP_DP: Int = 12
        const val LONG_PRESS_MS: Long = 500L
        const val SWIPE_MIN_DISTANCE_DP: Int = 24
    }

    @Volatile
    private var isInert: Boolean = false

    private var downTsMs: Long = 0L
    private var downXDp: Int = 0
    private var downYDp: Int = 0
    private var downPointerId: Int = -1
    private var lastMoveEmitTsMs: Long = 0L

    val inertMode: Boolean get() = isInert

    fun isOwnedBy(owner: Any): Boolean = ownerRef?.get() === owner

    /** Converts this callback into a zero-overhead pure pass-through preserving callback chains. */
    fun inert() {
        isInert = true
        downPointerId = -1
    }

    fun reactivate() {
        val boundRef = activityRef
        if (boundRef != null) {
            val boundAct = boundRef.get()
            if (boundAct == null || boundAct.isDestroyed) {
                inert()
                return
            }
        }
        isInert = false
    }

    override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
        if (!isInert && event != null) {
            try {
                val boundRef = activityRef
                val boundDestroyed = if (boundRef != null) {
                    val boundAct = boundRef.get()
                    boundAct == null || boundAct.isDestroyed
                } else {
                    false
                }
                if (boundDestroyed) {
                    inert()
                } else {
                    handleMotionEvent(event)
                }
            } catch (t: Throwable) {
                try {
                    onError?.invoke(t)
                } catch (_: Throwable) {
                    // Never propagate
                }
            }
        }
        return delegate.dispatchTouchEvent(event)
    }

    private fun handleMotionEvent(event: MotionEvent) {
        val density = densityProvider().let { if (it.isFinite() && it > 0f) it else 1f }
        val action = event.actionMasked
        val idx = event.actionIndex.coerceIn(0, maxOf(0, event.pointerCount - 1))
        val pointerId = event.getPointerId(idx).coerceIn(0, 255)
        val xDp = (event.getX(idx) / density).roundToInt()
        val yDp = (event.getY(idx) / density).roundToInt()
        val nowMs = clockMs()

        when (action) {
            MotionEvent.ACTION_DOWN -> {
                downTsMs = nowMs
                downXDp = xDp
                downYDp = yDp
                downPointerId = pointerId
                lastMoveEmitTsMs = nowMs
                onTouch(
                    nowMs,
                    RecordPayload.TouchEvent(
                        phase = TouchPhase.DOWN,
                        pointerId = pointerId,
                        xDp = xDp,
                        yDp = yDp,
                    ),
                )
            }
            MotionEvent.ACTION_MOVE -> {
                if (nowMs - lastMoveEmitTsMs >= moveThrottleMs) {
                    lastMoveEmitTsMs = nowMs
                    onTouch(
                        nowMs,
                        RecordPayload.TouchEvent(
                            phase = TouchPhase.MOVE,
                            pointerId = pointerId,
                            xDp = xDp,
                            yDp = yDp,
                        ),
                    )
                }
            }
            MotionEvent.ACTION_UP -> {
                onTouch(
                    nowMs,
                    RecordPayload.TouchEvent(
                        phase = TouchPhase.UP,
                        pointerId = pointerId,
                        xDp = xDp,
                        yDp = yDp,
                    ),
                )
                if (pointerId == downPointerId) {
                    val dx = xDp - downXDp
                    val dy = yDp - downYDp
                    val distMax = maxOf(abs(dx), abs(dy))
                    val durationMs = nowMs - downTsMs
                    if (distMax >= SWIPE_MIN_DISTANCE_DP) {
                        val direction = if (abs(dx) >= abs(dy)) {
                            if (dx > 0) SwipeDirection.RIGHT else SwipeDirection.LEFT
                        } else {
                            if (dy > 0) SwipeDirection.DOWN else SwipeDirection.UP
                        }
                        onTouch(
                            nowMs,
                            RecordPayload.TouchEvent(
                                phase = TouchPhase.SWIPE,
                                pointerId = pointerId,
                                xDp = downXDp,
                                yDp = downYDp,
                                swipe = SwipeDetails(endXDp = xDp, endYDp = yDp, direction = direction),
                            ),
                        )
                    } else if (distMax <= TAP_SLOP_DP) {
                        val gesturePhase = if (durationMs >= LONG_PRESS_MS) TouchPhase.LONG_PRESS else TouchPhase.TAP
                        onTouch(
                            nowMs,
                            RecordPayload.TouchEvent(
                                phase = gesturePhase,
                                pointerId = pointerId,
                                xDp = xDp,
                                yDp = yDp,
                            ),
                        )
                    }
                    downPointerId = -1
                }
            }
            MotionEvent.ACTION_CANCEL -> {
                downPointerId = -1
                onTouch(
                    nowMs,
                    RecordPayload.TouchEvent(
                        phase = TouchPhase.CANCEL,
                        pointerId = pointerId,
                        xDp = xDp,
                        yDp = yDp,
                    ),
                )
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent?): Boolean = delegate.dispatchKeyEvent(event)
    override fun dispatchKeyShortcutEvent(event: KeyEvent?): Boolean = delegate.dispatchKeyShortcutEvent(event)
    override fun dispatchTrackballEvent(event: MotionEvent?): Boolean = delegate.dispatchTrackballEvent(event)
    override fun dispatchGenericMotionEvent(event: MotionEvent?): Boolean = delegate.dispatchGenericMotionEvent(event)
    override fun dispatchPopulateAccessibilityEvent(event: AccessibilityEvent?): Boolean =
        delegate.dispatchPopulateAccessibilityEvent(event)
    override fun onCreatePanelView(featureId: Int): View? = delegate.onCreatePanelView(featureId)
    override fun onCreatePanelMenu(featureId: Int, menu: Menu): Boolean = delegate.onCreatePanelMenu(featureId, menu)
    override fun onPreparePanel(featureId: Int, view: View?, menu: Menu): Boolean =
        delegate.onPreparePanel(featureId, view, menu)
    override fun onMenuOpened(featureId: Int, menu: Menu): Boolean = delegate.onMenuOpened(featureId, menu)
    override fun onMenuItemSelected(featureId: Int, item: MenuItem): Boolean =
        delegate.onMenuItemSelected(featureId, item)
    override fun onWindowAttributesChanged(attrs: WindowManager.LayoutParams?) = delegate.onWindowAttributesChanged(attrs)
    override fun onContentChanged() = delegate.onContentChanged()
    override fun onWindowFocusChanged(hasFocus: Boolean) = delegate.onWindowFocusChanged(hasFocus)
    override fun onAttachedToWindow() = delegate.onAttachedToWindow()
    override fun onDetachedFromWindow() = delegate.onDetachedFromWindow()
    override fun onPanelClosed(featureId: Int, menu: Menu) = delegate.onPanelClosed(featureId, menu)
    override fun onSearchRequested(): Boolean = delegate.onSearchRequested()
    override fun onSearchRequested(searchEvent: SearchEvent?): Boolean = delegate.onSearchRequested(searchEvent)
    override fun onWindowStartingActionMode(callback: ActionMode.Callback?): ActionMode? =
        delegate.onWindowStartingActionMode(callback)
    override fun onWindowStartingActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? =
        delegate.onWindowStartingActionMode(callback, type)
    override fun onActionModeStarted(mode: ActionMode?) = delegate.onActionModeStarted(mode)
    override fun onActionModeFinished(mode: ActionMode?) = delegate.onActionModeFinished(mode)

    override fun onProvideKeyboardShortcuts(
        data: MutableList<KeyboardShortcutGroup>?,
        menu: Menu?,
        deviceId: Int,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            delegate.onProvideKeyboardShortcuts(data, menu, deviceId)
        }
    }

    override fun onPointerCaptureChanged(hasCapture: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            delegate.onPointerCaptureChanged(hasCapture)
        }
    }
}
