package com.ratata.reactnative

import android.app.Activity
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.res.Configuration
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewTreeObserver
import com.ratata.replay.core.Orientation
import com.ratata.replay.core.RecordPayload
import java.lang.ref.WeakReference
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

/**
 * Lifecycle, draw-dirty-bit, rotation-guard, and `ComponentCallbacks2` tracker.
 *
 * Guarantees:
 * - Holds only [WeakReference] to the active [Activity] (zero Activity leaks, including inside
 *   [FixedWindowCallback] `densityProvider`).
 * - `ViewTreeObserver.OnDrawListener` sets ONLY an `AtomicBoolean dirty = true` (zero allocation or
 *   traversal work inside `onDraw`!).
 * - All `Window.callback` and `ViewTreeObserver` mutations execute on the Android Main Thread.
 * - Rotation guard (`activity.isChangingConfigurations`) emits a `ViewportEvent (0x06)` instead of
 *   spurious `Background` / session end transitions.
 * - Forwards `onTrimMemory(level)` to throttle/release buffers cleanly.
 */
class ActivityLifecycleTracker(
    private val onForeground: (Activity) -> Unit,
    private val onBackground: () -> Unit,
    private val onViewportChanged: (RecordPayload.ViewportEvent) -> Unit,
    private val onTrimMemorySignal: (Int) -> Unit,
    private val onTouch: (Long, RecordPayload.TouchEvent) -> Unit,
    private val onError: ((Throwable) -> Unit)? = null,
    private val clockMs: () -> Long = System::currentTimeMillis,
) : Application.ActivityLifecycleCallbacks, ComponentCallbacks2 {

    private val stateLock = Any()
    private val mainHandler: Handler? = createMainHandlerOrNull()

    private var application: Application? = null

    @Volatile
    private var currentActivityRef: WeakReference<Activity>? = null

    private val startedActivitySet = WeakHashMap<Activity, Boolean>()
    private val changingConfigActivities = WeakHashMap<Activity, Boolean>()
    private var awaitingConfigChangeStart: Boolean = false
    private var backgroundTrimObserved: Boolean = false
    private val installedCallbacks = WeakHashMap<Activity, WeakReference<FixedWindowCallback>>()
    private var attachedDrawViewRef: WeakReference<View>? = null
    private var attachedDrawActivityRef: WeakReference<Activity>? = null
    private var registered: Boolean = false
    private var lifecycleGeneration: Long = 0L

    val dirty: AtomicBoolean = AtomicBoolean(false)

    // Strict zero-work OnDrawListener: ONLY flips the dirty flag!
    private val onDrawListener = ViewTreeObserver.OnDrawListener {
        dirty.set(true)
    }

    val currentActivity: Activity? get() = currentActivityRef?.get()?.takeUnless { it.isDestroyed }

    private fun pruneDestroyedCallbacksLocked() {
        val cbIt = installedCallbacks.entries.iterator()
        while (cbIt.hasNext()) {
            val entry = cbIt.next()
            val cb = entry.value.get()
            if (cb == null || entry.key.isDestroyed) {
                cb?.inert()
                cbIt.remove()
            }
        }
    }

    private fun pruneDestroyedStartedLocked() {
        val it = startedActivitySet.keys.iterator()
        while (it.hasNext()) {
            val act = it.next()
            if (act.isDestroyed) {
                it.remove()
            }
        }
        pruneDestroyedCallbacksLocked()
    }

    fun register(app: Application, initialActivity: Activity? = null) {
        val mustUnregisterPrior = synchronized(stateLock) {
            registered && application !== app
        }
        if (mustUnregisterPrior) {
            unregister()
        }

        var activityToAttach: Activity? = null
        var shouldDetachDraw = false
        val attachGen: Long
        synchronized(stateLock) {
            if (!registered) {
                application = app
                app.registerActivityLifecycleCallbacks(this)
                app.registerComponentCallbacks(this)
                registered = true
                lifecycleGeneration++
            }
            changingConfigActivities.clear()
            awaitingConfigChangeStart = false
            backgroundTrimObserved = false
            pruneDestroyedStartedLocked()
            attachGen = lifecycleGeneration
            val validInitial = if (initialActivity != null && !initialActivity.isDestroyed) initialActivity else null
            if (validInitial != null) {
                currentActivityRef = WeakReference(validInitial)
                startedActivitySet[validInitial] = true
                dirty.set(true)
                activityToAttach = validInitial
            } else if (startedActivitySet.isEmpty()) {
                currentActivityRef = null
                dirty.set(false)
                shouldDetachDraw = true
            } else {
                val existing = currentActivityRef?.get()
                if (existing == null || existing.isDestroyed || !startedActivitySet.containsKey(existing)) {
                    if (existing != null && existing.isDestroyed) {
                        installedCallbacks.remove(existing)?.get()?.inert()
                    }
                    val promoted = startedActivitySet.keys.firstOrNull()
                    if (promoted != null) {
                        currentActivityRef = WeakReference(promoted)
                        dirty.set(true)
                        activityToAttach = promoted
                    } else {
                        currentActivityRef = null
                        dirty.set(false)
                        shouldDetachDraw = true
                    }
                } else {
                    dirty.set(true)
                }
            }
        }
        val toAttach = activityToAttach
        if (toAttach != null) {
            attachUiHooksOnMain(toAttach, attachGen)
        } else if (shouldDetachDraw) {
            detachDrawListener()
        }
    }

    fun unregister() {
        val wasRegistered: Boolean
        val detachGen: Long
        val appToUnregister: Application?
        val viewToDetach: View?
        synchronized(stateLock) {
            wasRegistered = registered
            lifecycleGeneration++
            detachGen = lifecycleGeneration
            viewToDetach = attachedDrawViewRef?.get()
            attachedDrawViewRef = null
            attachedDrawActivityRef = null
            for (ref in installedCallbacks.values) {
                ref.get()?.inert()
            }
            installedCallbacks.clear()
            currentActivityRef = null
            startedActivitySet.clear()
            changingConfigActivities.clear()
            awaitingConfigChangeStart = false
            backgroundTrimObserved = false
            appToUnregister = application
            application = null
            registered = false
        }
        if (viewToDetach != null) {
            runOnMainThread {
                val shouldDetach = synchronized(stateLock) {
                    lifecycleGeneration == detachGen || attachedDrawViewRef?.get() !== viewToDetach
                }
                if (shouldDetach) {
                    detachDrawListenerView(viewToDetach)
                }
            }
        }
        if (wasRegistered && appToUnregister != null) {
            try {
                appToUnregister.unregisterActivityLifecycleCallbacks(this)
                appToUnregister.unregisterComponentCallbacks(this)
            } catch (_: Throwable) {
                // Safe cleanup
            }
        }
    }

    fun consumeDirtyFlag(): Boolean = dirty.getAndSet(false)

    fun markDirtyIfLive() {
        synchronized(stateLock) {
            pruneDestroyedCallbacksLocked()
            val existing = currentActivityRef?.get()
            if (existing != null && !existing.isDestroyed && (!registered || startedActivitySet.containsKey(existing))) {
                dirty.set(true)
            }
        }
    }

    fun attachToActivity(activity: Activity) {
        val expectedGen = synchronized(stateLock) {
            pruneDestroyedCallbacksLocked()
            if (activity.isDestroyed) return
            currentActivityRef = WeakReference(activity)
            if (registered) {
                startedActivitySet[activity] = true
            }
            dirty.set(true)
            lifecycleGeneration
        }
        attachUiHooksOnMain(activity, expectedGen)
    }

    fun syncDetachedActivity(initialActivity: Activity?) {
        var activityToAttach: Activity? = null
        var shouldDetachDraw = false
        val expectedGen = synchronized(stateLock) {
            pruneDestroyedCallbacksLocked()
            val validInitial = if (initialActivity != null && !initialActivity.isDestroyed) initialActivity else null
            if (validInitial != null) {
                currentActivityRef = WeakReference(validInitial)
                if (registered) {
                    startedActivitySet[validInitial] = true
                }
                dirty.set(true)
                activityToAttach = validInitial
            } else {
                val existing = currentActivityRef?.get()
                if (existing == null || existing.isDestroyed) {
                    if (existing != null) {
                        installedCallbacks.remove(existing)?.get()?.inert()
                    }
                    currentActivityRef = null
                    dirty.set(false)
                    shouldDetachDraw = true
                } else {
                    dirty.set(true)
                }
            }
            lifecycleGeneration
        }
        val toAttach = activityToAttach
        if (toAttach != null) {
            attachUiHooksOnMain(toAttach, expectedGen)
        } else if (shouldDetachDraw) {
            detachDrawListener()
        }
    }

    private fun isActivityAttachStillValidLocked(act: Activity, expectedGen: Long): Boolean =
        lifecycleGeneration == expectedGen &&
            currentActivityRef?.get() === act &&
            !act.isDestroyed &&
            (!registered || startedActivitySet.containsKey(act))

    private fun attachUiHooksOnMain(activity: Activity, expectedGen: Long) {
        val validBeforeDispatch = synchronized(stateLock) {
            isActivityAttachStillValidLocked(activity, expectedGen)
        }
        if (!validBeforeDispatch) return
        val actRef = WeakReference(activity)
        runOnMainThread {
            val act = actRef.get() ?: return@runOnMainThread
            val stillValid = synchronized(stateLock) {
                isActivityAttachStillValidLocked(act, expectedGen)
            }
            if (!stillValid) return@runOnMainThread
            installWindowCallbackOnMain(act, expectedGen)
            attachDrawListenerOnMain(act, expectedGen)
        }
    }

    private fun installWindowCallbackOnMain(activity: Activity, expectedGen: Long) {
        try {
            val preCheckValid = synchronized(stateLock) {
                isActivityAttachStillValidLocked(activity, expectedGen)
            }
            if (!preCheckValid) return

            val window = activity.window ?: return
            val alreadyInstalled = synchronized(stateLock) {
                if (!isActivityAttachStillValidLocked(activity, expectedGen)) return
                val existing = installedCallbacks[activity]?.get()
                if (existing != null) {
                    existing.reactivate()
                    true
                } else {
                    false
                }
            }
            if (alreadyInstalled) return

            val currentCb = window.callback ?: return
            if (currentCb is FixedWindowCallback && currentCb.isOwnedBy(this)) {
                synchronized(stateLock) {
                    if (!isActivityAttachStillValidLocked(activity, expectedGen)) return
                    installedCallbacks[activity] = WeakReference(currentCb)
                    currentCb.reactivate()
                }
                return
            }
            // Capture WeakReference(activity) + Application Resources and wrap installedCallbacks
            // values in WeakReference so WeakHashMap values NEVER strongly retain their Activity
            // key (even when FixedWindowCallback.delegate === activity on Android PhoneWindow).
            val actRef = WeakReference(activity)
            val appRes = activity.applicationContext?.resources
            val wrapped = FixedWindowCallback(
                delegate = currentCb,
                densityProvider = {
                    val res = actRef.get()?.resources ?: appRes
                    val d = res?.displayMetrics?.density ?: 1f
                    if (d.isFinite() && d > 0f) d else 1f
                },
                clockMs = clockMs,
                onTouch = onTouch,
                onError = onError,
                ownerRef = WeakReference(this),
                activityRef = actRef,
            )
            val keep = synchronized(stateLock) {
                if (!isActivityAttachStillValidLocked(activity, expectedGen)) {
                    false
                } else {
                    installedCallbacks[activity] = WeakReference(wrapped)
                    true
                }
            }
            if (keep) {
                window.callback = wrapped
                val postCommitValid = synchronized(stateLock) {
                    if (!isActivityAttachStillValidLocked(activity, expectedGen)) {
                        if (installedCallbacks[activity]?.get() === wrapped) {
                            installedCallbacks.remove(activity)
                        }
                        false
                    } else {
                        true
                    }
                }
                if (!postCommitValid) {
                    wrapped.inert()
                    if (window.callback === wrapped) {
                        window.callback = currentCb
                    }
                }
            } else {
                wrapped.inert()
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    private fun attachDrawListenerOnMain(activity: Activity, expectedGen: Long) {
        val previousView = synchronized(stateLock) {
            if (!isActivityAttachStillValidLocked(activity, expectedGen)) return
            val prev = attachedDrawViewRef?.get()
            attachedDrawViewRef = null
            attachedDrawActivityRef = null
            prev
        }
        if (previousView != null) {
            detachDrawListenerView(previousView)
        }
        try {
            val decor = activity.window?.decorView ?: return
            val vto = decor.viewTreeObserver
            if (vto.isAlive) {
                val keep = synchronized(stateLock) {
                    if (!isActivityAttachStillValidLocked(activity, expectedGen)) {
                        false
                    } else {
                        attachedDrawViewRef = WeakReference(decor)
                        attachedDrawActivityRef = WeakReference(activity)
                        true
                    }
                }
                if (keep) {
                    vto.addOnDrawListener(onDrawListener)
                    val postCommitValid = synchronized(stateLock) {
                        if (!isActivityAttachStillValidLocked(activity, expectedGen)) {
                            if (attachedDrawViewRef?.get() === decor) {
                                attachedDrawViewRef = null
                                attachedDrawActivityRef = null
                            }
                            false
                        } else {
                            true
                        }
                    }
                    if (!postCommitValid) {
                        detachDrawListenerView(decor)
                    }
                }
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    private fun detachDrawListener() {
        val view = synchronized(stateLock) {
            val v = attachedDrawViewRef?.get()
            attachedDrawViewRef = null
            attachedDrawActivityRef = null
            v
        }
        if (view != null) {
            runOnMainThread {
                val shouldDetach = synchronized(stateLock) {
                    attachedDrawViewRef?.get() !== view
                }
                if (shouldDetach) {
                    detachDrawListenerView(view)
                }
            }
        }
    }

    private fun detachDrawListenerView(view: View) {
        try {
            val vto = view.viewTreeObserver
            if (vto.isAlive) {
                vto.removeOnDrawListener(onDrawListener)
            }
        } catch (_: Throwable) {
            // Ignore detached observer
        }
    }

    private fun createMainHandlerOrNull(): Handler? = try {
        val looper = Looper.getMainLooper()
        if (looper != null) Handler(looper) else null
    } catch (_: Throwable) {
        null
    }

    private fun runOnMainThread(action: () -> Unit) {
        val mainLooper = try {
            Looper.getMainLooper()
        } catch (_: Throwable) {
            null
        }
        if (mainLooper == null || Looper.myLooper() === mainLooper) {
            action()
        } else {
            val handler = mainHandler
            if (handler != null) {
                handler.post(action)
            } else {
                action()
            }
        }
    }

    private fun buildViewportEvent(activity: Activity): RecordPayload.ViewportEvent {
        val dm = activity.resources.displayMetrics
        val density = dm.density.let { if (it.isFinite() && it > 0f) it else 1f }
        val wDp = (dm.widthPixels / density).roundToInt().coerceIn(0, 0xFFFF)
        val hDp = (dm.heightPixels / density).roundToInt().coerceIn(0, 0xFFFF)
        val orient = if (activity.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE) {
            Orientation.LANDSCAPE_LEFT
        } else {
            Orientation.PORTRAIT
        }
        return RecordPayload.ViewportEvent(
            wDp = wDp,
            hDp = hDp,
            orientation = orient,
            kbVisible = false,
            kbHDp = 0,
            safeTop = 0,
            safeBottom = 0,
        )
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        synchronized(stateLock) {
            if (!registered) return
        }
        // Tracked on start/resume
    }

    override fun onActivityStarted(activity: Activity) {
        try {
            val wasChanging: Boolean
            val wasEmpty: Boolean
            val wasBgTrim: Boolean
            val expectedGen: Long
            synchronized(stateLock) {
                if (!registered) return
                pruneDestroyedCallbacksLocked()
                wasEmpty = startedActivitySet.isEmpty()
                wasBgTrim = backgroundTrimObserved
                backgroundTrimObserved = false
                wasChanging = awaitingConfigChangeStart
                awaitingConfigChangeStart = false
                changingConfigActivities.remove(activity)
                startedActivitySet[activity] = true
                currentActivityRef = WeakReference(activity)
                dirty.set(true)
                expectedGen = lifecycleGeneration
            }
            attachUiHooksOnMain(activity, expectedGen)
            if (wasChanging) {
                if (wasBgTrim) {
                    onForeground(activity)
                }
                onViewportChanged(buildViewportEvent(activity))
            } else if (wasEmpty || wasBgTrim) {
                onForeground(activity)
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onActivityResumed(activity: Activity) {
        try {
            val expectedGen: Long
            val shouldNotifyForeground: Boolean
            synchronized(stateLock) {
                if (!registered) return
                pruneDestroyedCallbacksLocked()
                val wasEmpty = startedActivitySet.isEmpty()
                val wasBgTrim = backgroundTrimObserved
                val wasConfigChange = awaitingConfigChangeStart
                backgroundTrimObserved = false
                awaitingConfigChangeStart = false
                changingConfigActivities.remove(activity)
                startedActivitySet[activity] = true
                currentActivityRef = WeakReference(activity)
                dirty.set(true)
                expectedGen = lifecycleGeneration
                shouldNotifyForeground = wasBgTrim || (wasEmpty && !wasConfigChange)
            }
            if (shouldNotifyForeground) {
                onForeground(activity)
            }
            attachUiHooksOnMain(activity, expectedGen)
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onActivityPaused(activity: Activity) {
        try {
            val emitViewport = synchronized(stateLock) {
                if (!registered) return
                if (activity.isChangingConfigurations) {
                    changingConfigActivities[activity] = true
                    true
                } else {
                    false
                }
            }
            if (emitViewport) {
                onViewportChanged(buildViewportEvent(activity))
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onActivityStopped(activity: Activity) {
        try {
            val actChanging: Boolean
            val nowEmpty: Boolean
            var fallbackToAttach: Activity? = null
            var attachGen: Long = 0L
            synchronized(stateLock) {
                if (!registered) return
                actChanging = activity.isChangingConfigurations || (changingConfigActivities.remove(activity) != null)
                startedActivitySet.remove(activity)
                pruneDestroyedStartedLocked()
                val remaining = startedActivitySet.keys.firstOrNull()
                nowEmpty = (remaining == null)
                awaitingConfigChangeStart = actChanging && nowEmpty
                if (currentActivityRef?.get() === activity) {
                    if (remaining != null) {
                        currentActivityRef = WeakReference(remaining)
                        dirty.set(true)
                        fallbackToAttach = remaining
                        attachGen = lifecycleGeneration
                    } else if (!actChanging) {
                        currentActivityRef = null
                        dirty.set(false)
                    }
                } else if (nowEmpty && !actChanging) {
                    currentActivityRef = null
                    dirty.set(false)
                }
            }
            val fallback = fallbackToAttach
            if (fallback != null) {
                attachUiHooksOnMain(fallback, attachGen)
            }
            if (actChanging) {
                // Rotation / configuration change: do NOT emit Background!
                onViewportChanged(buildViewportEvent(activity))
            } else if (nowEmpty) {
                detachDrawListener()
                onBackground()
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {
        synchronized(stateLock) {
            if (!registered) return
        }
        // No-op
    }

    override fun onActivityDestroyed(activity: Activity) {
        try {
            val shouldDetach: Boolean
            val becameBackground: Boolean
            var fallbackToAttach: Activity? = null
            var attachGen: Long = 0L
            synchronized(stateLock) {
                if (!registered) return
                val actChanging = activity.isChangingConfigurations || (changingConfigActivities.remove(activity) != null)
                val wasStarted = startedActivitySet.remove(activity) != null
                pruneDestroyedStartedLocked()
                val remaining = startedActivitySet.keys.firstOrNull()
                val nowEmpty = (remaining == null)
                if (actChanging && nowEmpty && wasStarted) {
                    awaitingConfigChangeStart = true
                }
                becameBackground = wasStarted && nowEmpty && !actChanging
                installedCallbacks.remove(activity)?.get()?.inert()
                val drawAttachedToDestroyed = attachedDrawActivityRef?.get() === activity
                if (currentActivityRef?.get() === activity) {
                    if (remaining != null) {
                        currentActivityRef = WeakReference(remaining)
                        dirty.set(true)
                        fallbackToAttach = remaining
                        attachGen = lifecycleGeneration
                        shouldDetach = false
                    } else {
                        currentActivityRef = null
                        dirty.set(false)
                        shouldDetach = true
                    }
                } else {
                    if (nowEmpty && !actChanging) {
                        currentActivityRef = null
                        dirty.set(false)
                    }
                    if (drawAttachedToDestroyed && remaining != null) {
                        val existingCurr = currentActivityRef?.get()
                        val target = if (existingCurr != null && !existingCurr.isDestroyed && startedActivitySet.containsKey(existingCurr)) {
                            existingCurr
                        } else {
                            remaining
                        }
                        currentActivityRef = WeakReference(target)
                        dirty.set(true)
                        fallbackToAttach = target
                        attachGen = lifecycleGeneration
                        shouldDetach = false
                    } else {
                        shouldDetach = nowEmpty || drawAttachedToDestroyed || becameBackground
                    }
                }
            }
            val fallback = fallbackToAttach
            if (fallback != null) {
                attachUiHooksOnMain(fallback, attachGen)
            } else if (shouldDetach) {
                detachDrawListener()
            }
            if (becameBackground) {
                onBackground()
            }
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        try {
            val act = synchronized(stateLock) {
                if (!registered) return
                currentActivityRef?.get()?.takeUnless { it.isDestroyed }
            } ?: return
            onViewportChanged(buildViewportEvent(act))
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onLowMemory() {
        try {
            synchronized(stateLock) {
                if (!registered) return
                backgroundTrimObserved = true
            }
            @Suppress("DEPRECATION")
            onTrimMemorySignal(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }

    override fun onTrimMemory(level: Int) {
        try {
            synchronized(stateLock) {
                if (!registered) return
                if (level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) {
                    backgroundTrimObserved = true
                }
            }
            onTrimMemorySignal(level)
        } catch (t: Throwable) {
            onError?.invoke(t)
        }
    }
}
