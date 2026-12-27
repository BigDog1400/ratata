package com.ratata.reactnative

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.View
import com.ratata.replay.core.AtomicDiskSpool
import com.ratata.replay.core.CaptureMode
import com.ratata.replay.core.CircuitBreaker
import com.ratata.replay.core.Compression
import com.ratata.replay.core.DeviceThrottleController
import com.ratata.replay.core.DirtyTileRedactor
import com.ratata.replay.core.FrameDiffResult
import com.ratata.replay.core.LifecycleState
import com.ratata.replay.core.MaskPolicyConfig
import com.ratata.replay.core.NavType
import com.ratata.replay.core.NodePool
import com.ratata.replay.core.Platform
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpChunkBuilder
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.RtrpHex
import com.ratata.replay.core.RtrpVarint
import com.ratata.replay.core.WireframeTreeDiffer
import java.io.File
import java.util.UUID

/**
 * Full Native Android Session Replay Engine coordinating:
 * - [ActivityLifecycleTracker] (WeakReference Activity, rotation guard, OnDrawListener dirty bit)
 * - [AndroidViewExtractor] + double-buffered [NodePool] (<= 4 ms budget, P0/P1/P2 masking, FLAG_SECURE)
 * - Opt-in [AndroidTileCapture] (`capture_mode = 1`, pre-encode pixel redaction)
 * - [WireframeTreeDiffer] (`Keyframe 0x01` / `DeltaFrame 0x02`)
 * - [DeviceThrottleController] (`isLowRamDevice`, `onTrimMemory`, battery, thermal)
 * - [CircuitBreaker] (5 consecutive Throwable errors -> OPEN session latch)
 * - [RtrpChunkBuilder] -> [AtomicDiskSpool] (4 MiB FIFO) -> [RtrpHttpUploader] (raw binary HTTP)
 *
 * Conforms 100% to `SCOPE.md` LOCKED Cross-Platform Native Bridge Contract v1.
 */
class AndroidReplayEngine(
    private val context: Context,
    spoolDir: File = File(context.cacheDir, "ratata_replay_spool"),
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val nanoClock: () -> Long = System::nanoTime,
    private val mainHandler: Handler? = createMainHandlerOrNull(),
    private val viewInspectorHook: ((View) -> Unit)? = null,
) {
    companion object {
        private const val MAX_SPOOL_BYTES_CAP: Int = 16 * 1024 * 1024 // 16 MiB upper safety cap
        private const val MAX_WALK_BUDGET_MS: Long = Long.MAX_VALUE / 1_000_000L

        private fun createMainHandlerOrNull(): Handler? {
            return try {
                val looper = Looper.getMainLooper()
                if (looper != null) Handler(looper) else null
            } catch (_: Throwable) {
                null
            }
        }

        private fun detectLowRamDevice(context: Context): Boolean {
            return try {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                am?.isLowRamDevice ?: false
            } catch (_: Throwable) {
                false
            }
        }

        private fun detectTotalRamMb(context: Context): Long {
            return try {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                if (am != null) {
                    val info = ActivityManager.MemoryInfo()
                    am.getMemoryInfo(info)
                    (info.totalMem / (1024L * 1024L)).coerceAtLeast(0L)
                } else {
                    0L
                }
            } catch (_: Throwable) {
                0L
            }
        }
    }

    enum class EngineState(val wireName: String) {
        IDLE("idle"),
        ACTIVE("active"),
        PAUSED("paused"),
        STOPPED("stopped"),
        ERROR("error"),
        UNAVAILABLE("unavailable"),
    }

    enum class UploadMode(val wireName: String) {
        JS("js"),
        NATIVE("native");

        companion object {
            fun parse(raw: String?): UploadMode = when (raw?.lowercase()) {
                "native" -> NATIVE
                else -> JS
            }
        }
    }

    data class StartCaptureConfig(
        val sessionId: String,
        val windowId: String = RtrpConstants.ZERO_UUID,
        val apiKey: String = "",
        val host: String = "",
        val initialChunkSeq: Long = 0L,
        val captureMode: CaptureMode = CaptureMode.MOBILE_WIREFRAME,
        val compression: Compression = Compression.DEFLATE_RAW,
        val maskAllTextInputs: Boolean = true,
        val maskAllText: Boolean = false,
        val maskAllImages: Boolean = false,
        val piiScrubber: Boolean = true,
        val flushIntervalMs: Long = 5_000L,
        val maxNodesPerFrame: Int = WireframeTreeDiffer.DEFAULT_MAX_NODES,
        val maxTreeDepth: Int = WireframeTreeDiffer.DEFAULT_MAX_DEPTH,
        val maxWalkBudgetMs: Long = 4L,
        val throttleMs: Long = DeviceThrottleController.DEFAULT_NORMAL_INTERVAL_MS,
        val maxSpoolBytes: Int = AtomicDiskSpool.DEFAULT_MAX_BYTES,
        val sdkVersion: String = RtrpConstants.DEFAULT_SDK_VER,
        val uploadMode: UploadMode = UploadMode.JS,
    )

    data class SessionContextUpdate(
        val sessionId: String,
        val windowId: String = RtrpConstants.ZERO_UUID,
        val distinctId: String? = null,
        val apiKey: String? = null,
        val host: String? = null,
        val initialChunkSeq: Long = 0L,
        val identityEpoch: Long = 0L,
    )

    data class StatusSnapshot(
        val available: Boolean,
        val state: String,
        val active: Boolean,
        val paused: Boolean,
        val reason: String?,
        val sessionId: String?,
        val windowId: String?,
        val captureMode: String,
        val platform: String,
        val circuitBreakerTripped: Boolean,
        val consecutiveErrors: Int,
        val bufferedRecords: Int,
        val spooledChunks: Int,
        val spooledBytes: Int,
        val lowRamMode: Boolean,
        val framesDropped: Int,
    )

    interface Listener {
        fun onReplayChunk(chunk: AtomicDiskSpool.SpooledChunk)
        fun onReplayStatusChange(status: StatusSnapshot)
        fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int)
    }

    private val manifestDefaults = RatataManifestConfig.load(context)
    private val nodePool = NodePool(NodePool.DEFAULT_CAPACITY)
    private val extractor = AndroidViewExtractor(nanoClock = nanoClock, viewInspectorHook = viewInspectorHook)
    private val tileCapture = AndroidTileCapture()
    private var differ = WireframeTreeDiffer(nanoClock = nanoClock)
    @Volatile
    private var throttle = DeviceThrottleController(isLowRamDevice = detectLowRamDevice(context))
    @Volatile
    private var spool = AtomicDiskSpool(spoolDir, AtomicDiskSpool.DEFAULT_MAX_BYTES)
    @Volatile
    private var uploader = createUploader(spool)
    private val chunkBuilder = RtrpChunkBuilder(
        platform = Platform.RN_ANDROID,
        captureMode = manifestDefaults.captureMode,
        compression = Compression.DEFLATE_RAW,
        hasCrc32 = true,
        sdkVer = RtrpConstants.DEFAULT_SDK_VER,
    )

    private val circuitBreaker = CircuitBreaker(
        maxConsecutiveFailures = CircuitBreaker.DEFAULT_MAX_CONSECUTIVE_FAILURES,
        onError = { err, count, fatal ->
            notifyError(
                code = if (fatal) "circuit_breaker_tripped" else "capture_error",
                message = err.message ?: err.javaClass.simpleName,
                fatal = fatal,
                consecutiveErrors = count,
            )
        },
        onTrip = { _, _ ->
            handleCircuitBreakerTrip()
        },
    )

    private val lifecycleTracker = ActivityLifecycleTracker(
        onForeground = { activity -> handleForeground(activity) },
        onBackground = { handleBackground() },
        onViewportChanged = { vp -> handleViewportChange(vp) },
        onTrimMemorySignal = { level -> handleTrimMemory(level) },
        onTouch = { tsMs, touch -> handleTouchEvent(tsMs, touch) },
        onError = { t -> circuitBreaker.recordFailure(t) },
        clockMs = clockMs,
    )

    private val lock = Any()
    private val spoolDirRef: File = spoolDir

    @Volatile
    private var listener: Listener? = null

    private var state: EngineState = EngineState.IDLE
    private var stateReason: String? = null
    private var activeSessionId: String? = null
    private var activeWindowId: String? = null
    private var configuredHost: String = ""
    private var configuredApiKey: String = ""
    private var uploadMode: UploadMode = UploadMode.JS
    private var policy: MaskPolicyConfig = manifestDefaults.toMaskPolicyConfig()
    private var configuredMaxNodes: Int = WireframeTreeDiffer.DEFAULT_MAX_NODES
    private var configuredMaxDepth: Int = WireframeTreeDiffer.DEFAULT_MAX_DEPTH
    private var configuredWalkBudgetNs: Long = WireframeTreeDiffer.DEFAULT_MAX_WALK_BUDGET_NS
    private var flushIntervalMs: Long = 5_000L
    private var lastFlushTsMs: Long = 0L
    private var sessionMetaEmitted: Boolean = false
    private var tickerScheduled: Boolean = false
    private var tickerGeneration: Long = 0L
    private var activeTickerRunnable: Runnable? = null

    private data class FlushedChunkDispatch(
        val chunk: AtomicDiskSpool.SpooledChunk,
        val triggerNativeUpload: Boolean,
        val uploaderRef: RtrpHttpUploader,
    )

    private fun runCaptureTick(expectedGen: Long, self: Runnable) {
        var flushed: FlushedChunkDispatch? = null
        synchronized(lock) {
            if (expectedGen != tickerGeneration) return
            tickerScheduled = false
            activeTickerRunnable = null
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            val decision = throttle.currentDecision()
            if (decision.level == DeviceThrottleController.ThrottleLevel.PAUSED) return
            val act = lifecycleTracker.currentActivity
            if (act != null && !act.isDestroyed && lifecycleTracker.consumeDirtyFlag()) {
                captureFrameInternal(act)
            }
            if (expectedGen != tickerGeneration || state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            val now = clockMs()
            if (flushIntervalMs > 0 && now - lastFlushTsMs >= flushIntervalMs && chunkBuilder.bufferedRecordCount > 0) {
                flushed = flushChunksLocked(isFinal = false)
            }
            if (expectedGen == tickerGeneration && state == EngineState.ACTIVE && !circuitBreaker.isOpen) {
                val handler = mainHandler
                val nextDecision = throttle.currentDecision()
                if (handler != null && nextDecision.level != DeviceThrottleController.ThrottleLevel.PAUSED) {
                    val nextDelay = nextDecision.captureIntervalMs.coerceIn(50L, 10_000L)
                    activeTickerRunnable = self
                    tickerScheduled = true
                    if (!handler.postDelayed(self, nextDelay)) {
                        activeTickerRunnable = null
                        tickerScheduled = false
                    }
                }
            }
        }
        dispatchFlushedChunk(flushed)
    }

    fun setListener(listener: Listener?) {
        this.listener = listener
    }

    fun getSpool(): AtomicDiskSpool = spool

    fun getUploader(): RtrpHttpUploader = uploader

    fun getThrottleController(): DeviceThrottleController = throttle

    fun getCircuitBreaker(): CircuitBreaker = circuitBreaker

    fun getLifecycleTracker(): ActivityLifecycleTracker = lifecycleTracker

    fun getStatus(): StatusSnapshot = synchronized(lock) { buildStatusSnapshotLocked() }

    fun startCapture(config: StartCaptureConfig, initialActivity: Activity? = null): Boolean {
        val statusToEmit: StatusSnapshot?
        val started: Boolean
        synchronized(lock) {
            if (circuitBreaker.isOpen) {
                cancelTickerLocked()
                state = EngineState.ERROR
                stateReason = "circuit_breaker_tripped"
                statusToEmit = null
                started = false
            } else {
                val safeSession = if (RtrpHex.isValidUuid(config.sessionId)) config.sessionId else RtrpConstants.ZERO_UUID
                val safeWindow = if (RtrpHex.isValidUuid(config.windowId)) config.windowId else RtrpConstants.ZERO_UUID

                if (config.maxSpoolBytes > 0) {
                    val safeMaxSpoolBytes = config.maxSpoolBytes.coerceAtMost(MAX_SPOOL_BYTES_CAP)
                    if (safeMaxSpoolBytes != spool.maxBytes) {
                        spool = AtomicDiskSpool(spoolDirRef, safeMaxSpoolBytes)
                        uploader.shutdown()
                        uploader = createUploader(spool)
                    }
                }

                policy = MaskPolicyConfig(
                    maskAllTextInputs = config.maskAllTextInputs,
                    maskAllText = config.maskAllText,
                    maskAllImages = config.maskAllImages,
                    piiScrubber = config.piiScrubber,
                    maskNativeIdPrefix = policy.maskNativeIdPrefix,
                    unmaskNativeIdPrefix = policy.unmaskNativeIdPrefix,
                )
                configuredMaxNodes = config.maxNodesPerFrame.coerceIn(1, NodePool.DEFAULT_CAPACITY)
                configuredMaxDepth = config.maxTreeDepth.coerceIn(1, 64)
                val safeWalkBudgetMs = config.maxWalkBudgetMs.coerceIn(1L, MAX_WALK_BUDGET_MS)
                configuredWalkBudgetNs = safeWalkBudgetMs * 1_000_000L
                flushIntervalMs = config.flushIntervalMs.coerceAtLeast(0L)
                uploadMode = config.uploadMode

                val safeThrottleMs = config.throttleMs.coerceIn(50L, 10_000L)
                throttle = DeviceThrottleController(
                    isLowRamDevice = throttle.isLowRam,
                    normalIntervalMs = safeThrottleMs,
                    throttledIntervalMs = maxOf(safeThrottleMs * 4L, DeviceThrottleController.DEFAULT_THROTTLED_INTERVAL_MS),
                )

                differ = WireframeTreeDiffer(
                    maxWalkBudgetNs = configuredWalkBudgetNs,
                    nanoClock = nanoClock,
                )

                activeSessionId = safeSession
                activeWindowId = safeWindow
                chunkBuilder.captureMode = config.captureMode
                chunkBuilder.compression = config.compression
                chunkBuilder.sdkVer = config.sdkVersion.ifEmpty { RtrpConstants.DEFAULT_SDK_VER }
                val clampedSeq = config.initialChunkSeq.coerceIn(0L, RtrpVarint.U32_MAX)
                chunkBuilder.resetForNewSession(safeSession, safeWindow, clampedSeq)
                configuredHost = config.host
                configuredApiKey = config.apiKey
                uploader.configure(configuredHost, configuredApiKey)
                extractor.resetIds()
                nodePool.clearAll()
                sessionMetaEmitted = false
                lastFlushTsMs = clockMs()

                val app = context.applicationContext as? Application
                if (app != null) {
                    lifecycleTracker.register(app, initialActivity)
                } else {
                    lifecycleTracker.syncDetachedActivity(initialActivity)
                }

                if (circuitBreaker.isOpen) {
                    cancelTickerLocked()
                    state = EngineState.ERROR
                    stateReason = "circuit_breaker_tripped"
                    statusToEmit = null // handleCircuitBreakerTrip() already emitted error/circuit_breaker_tripped
                    started = false
                } else {
                    cancelTickerLocked()
                    state = EngineState.ACTIVE
                    stateReason = null
                    scheduleTickerLocked()
                    statusToEmit = buildStatusSnapshotLocked()
                    started = true
                }
            }
        }
        statusToEmit?.let { notifyStatusChange(it) }
        return started
    }

    fun stopCapture(isFinal: Boolean): Boolean {
        val statusToEmit: StatusSnapshot?
        var flushed: FlushedChunkDispatch? = null
        synchronized(lock) {
            if (circuitBreaker.isOpen) {
                cancelTickerLocked()
                lifecycleTracker.unregister()
                tileCapture.release()
                nodePool.clearAll()
                differ.reset()
                state = EngineState.ERROR
                stateReason = "circuit_breaker_tripped"
                statusToEmit = null
            } else if (state == EngineState.IDLE || state == EngineState.STOPPED) {
                if (isFinal && chunkBuilder.bufferedRecordCount > 0) {
                    flushed = flushChunksLocked(isFinal = true)
                }
                if (!circuitBreaker.isOpen) {
                    state = EngineState.STOPPED
                    stateReason = "stopped"
                    statusToEmit = buildStatusSnapshotLocked()
                } else {
                    statusToEmit = null
                }
            } else {
                cancelTickerLocked()
                flushed = flushChunksLocked(isFinal = isFinal)
                lifecycleTracker.unregister()
                tileCapture.release()
                nodePool.clearAll()
                differ.reset()
                if (!circuitBreaker.isOpen) {
                    state = EngineState.STOPPED
                    stateReason = "stopped"
                    statusToEmit = buildStatusSnapshotLocked()
                } else {
                    statusToEmit = null
                }
            }
        }
        dispatchFlushedChunk(flushed)
        statusToEmit?.let { notifyStatusChange(it) }
        return true
    }

    fun pauseCapture(reason: String) {
        val statusToEmit: StatusSnapshot?
        synchronized(lock) {
            if (circuitBreaker.isOpen) {
                statusToEmit = null
            } else {
                if (state == EngineState.ACTIVE || state == EngineState.PAUSED) {
                    val effectiveReason = reason.ifEmpty { "manual" }
                    val dec = throttle.setExplicitPause(true, effectiveReason)
                    dec.lifecycleTransition?.let { lc ->
                        chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                    }
                    cancelTickerLocked()
                    state = EngineState.PAUSED
                    stateReason = dec.reason ?: effectiveReason
                }
                statusToEmit = buildStatusSnapshotLocked()
            }
        }
        statusToEmit?.let { notifyStatusChange(it) }
    }

    fun resumeCapture() {
        val statusToEmit: StatusSnapshot?
        synchronized(lock) {
            if (circuitBreaker.isOpen) {
                statusToEmit = null
            } else {
                if (state == EngineState.PAUSED) {
                    val dec = throttle.setExplicitPause(false, null)
                    if (dec.level == DeviceThrottleController.ThrottleLevel.PAUSED) {
                        state = EngineState.PAUSED
                        stateReason = dec.reason
                    } else {
                        state = EngineState.ACTIVE
                        stateReason = null
                        dec.lifecycleTransition?.let { lc ->
                            chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                        }
                        if (!sessionMetaEmitted) {
                            lifecycleTracker.markDirtyIfLive()
                        }
                        scheduleTickerLocked()
                    }
                }
                statusToEmit = buildStatusSnapshotLocked()
            }
        }
        statusToEmit?.let { notifyStatusChange(it) }
    }

    /**
     * Updates session/window context. Per `SCOPE.md` §2.7: on `(sessionId, windowId)` change,
     * seals & flushes prior session chunk (`is_final = true`), resets `chunkSeq = initialChunkSeq`,
     * clears diff baseline, and forces a new `Keyframe`.
     */
    fun setSessionContext(ctx: SessionContextUpdate) {
        val statusToEmit: StatusSnapshot?
        var flushed: FlushedChunkDispatch? = null
        synchronized(lock) {
            if (circuitBreaker.isOpen) {
                state = EngineState.ERROR
                stateReason = "circuit_breaker_tripped"
                statusToEmit = null
            } else {
                val newSession = if (RtrpHex.isValidUuid(ctx.sessionId)) ctx.sessionId else RtrpConstants.ZERO_UUID
                val newWindow = if (RtrpHex.isValidUuid(ctx.windowId)) ctx.windowId else RtrpConstants.ZERO_UUID

                if (!ctx.host.isNullOrEmpty() || !ctx.apiKey.isNullOrEmpty()) {
                    val nextHost = if (!ctx.host.isNullOrEmpty()) ctx.host else configuredHost
                    val nextKey = if (!ctx.apiKey.isNullOrEmpty()) ctx.apiKey else configuredApiKey
                    configuredHost = nextHost
                    configuredApiKey = nextKey
                    if (nextHost.isNotEmpty() && nextKey.isNotEmpty()) {
                        uploader.configure(nextHost, nextKey)
                    }
                }

                val changed = (activeSessionId != null && (activeSessionId != newSession || activeWindowId != newWindow))
                if (changed) {
                    // Seal and flush prior session with is_final = true BEFORE switching!
                    flushed = flushChunksLocked(isFinal = true)
                }

                if (circuitBreaker.isOpen) {
                    state = EngineState.ERROR
                    stateReason = "circuit_breaker_tripped"
                    statusToEmit = null
                } else {
                    activeSessionId = newSession
                    activeWindowId = newWindow
                    if (changed || chunkBuilder.sessionId != newSession || chunkBuilder.windowId != newWindow) {
                        val clampedSeq = ctx.initialChunkSeq.coerceIn(0L, RtrpVarint.U32_MAX)
                        chunkBuilder.resetForNewSession(newSession, newWindow, clampedSeq)
                        differ.reset()
                        nodePool.clearAll()
                        sessionMetaEmitted = false
                        if (state == EngineState.ACTIVE) {
                            lifecycleTracker.markDirtyIfLive()
                        }
                    }
                    statusToEmit = buildStatusSnapshotLocked()
                }
            }
        }
        dispatchFlushedChunk(flushed)
        statusToEmit?.let { notifyStatusChange(it) }
    }

    /**
     * Updates P1/P2 mask rules. P0 protections CANNOT be disabled.
     */
    fun setMaskRules(newPolicy: MaskPolicyConfig) {
        synchronized(lock) {
            policy = newPolicy
            differ.forceKeyframe()
        }
    }

    fun flushChunks(isFinal: Boolean): Int {
        val flushed = synchronized(lock) {
            flushChunksLocked(isFinal = isFinal)
        }
        dispatchFlushedChunk(flushed)
        return if (flushed != null) 1 else 0
    }

    fun drainSpool(maxChunks: Int): List<AtomicDiskSpool.SpooledChunk> = spool.peekBatch(maxChunks)

    fun ackSpoolChunk(chunkId: String): Boolean = spool.ack(chunkId)

    fun recordNavigation(route: String, prevRoute: String, navType: String) {
        synchronized(lock) {
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            circuitBreaker.guardUnit {
                val rSid = chunkBuilder.internString(route)
                val pSid = chunkBuilder.internString(prevRoute)
                val parsedNav = NavType.fromWireNameOrDefault(navType, NavType.PUSH)
                chunkBuilder.addRecord(
                    clockMs(),
                    RecordPayload.NavigationEvent(routeSid = rSid, prevRouteSid = pSid, navType = parsedNav),
                )
                differ.forceKeyframe()
            }
        }
    }

    fun recordCustomMarker(eventUuid: String, eventName: String) {
        synchronized(lock) {
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            circuitBreaker.guardUnit {
                val safeUuid = if (RtrpHex.isValidUuid(eventUuid)) eventUuid else UUID.randomUUID().toString()
                val nameSid = chunkBuilder.internString(eventName)
                chunkBuilder.addRecord(
                    clockMs(),
                    RecordPayload.CustomMarker(eventUuid = safeUuid, eventNameSid = nameSid),
                )
            }
        }
    }

    /**
     * Synchronous single-frame capture entry point (invoked by the throttled ticker and directly by tests).
     */
    fun captureFrameNow(activity: Activity): Boolean {
        return synchronized(lock) {
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen || activity.isDestroyed) return false
            captureFrameInternal(activity)
        }
    }

    private fun captureFrameInternal(activity: Activity): Boolean {
        return circuitBreaker.guard(false) {
            if (activity.isDestroyed) {
                return@guard false
            }
            val decision = throttle.currentDecision()
            if (decision.level == DeviceThrottleController.ThrottleLevel.PAUSED) {
                return@guard false
            }

            val effectiveMaxNodes = minOf(configuredMaxNodes, decision.maxNodesPerFrame)
            val nowMs = clockMs()

            if (!sessionMetaEmitted) {
                emitSessionMetaLocked(nowMs, decision.deviceFlags)
                sessionMetaEmitted = true
            }

            val frameStartNs = nanoClock()
            val extracted = extractor.extractActivity(
                activity = activity,
                pool = nodePool,
                policy = policy,
                maxNodes = effectiveMaxNodes,
                maxDepth = configuredMaxDepth,
                maxWalkBudgetNs = configuredWalkBudgetNs,
                startNs = frameStartNs,
            )

            chunkBuilder.setViewport(
                wDp = extracted.viewportW,
                hDp = extracted.viewportH,
                densityX100 = extracted.densityX100,
                orientation = extracted.orientation,
            )

            if (extracted.budgetExceeded) {
                val dropEvent = differ.recordBudgetAbort(1L)
                chunkBuilder.addRecord(nowMs, dropEvent)
                return@guard false
            }

            val diff = differ.diffActivePool(
                pool = nodePool,
                windows = extracted.windows,
                stringTable = chunkBuilder.stringTableBuilder,
                budgetNs = configuredWalkBudgetNs,
                startNs = frameStartNs,
            )

            when (diff) {
                is FrameDiffResult.NoChange -> return@guard true
                is FrameDiffResult.BudgetExceeded -> {
                    chunkBuilder.addRecord(nowMs, diff.lifecycleEvent)
                    return@guard false
                }
                is FrameDiffResult.KeyframeEmitted -> {
                    chunkBuilder.addRecord(nowMs, diff.keyframe)
                    for (mr in diff.maskRegions) {
                        chunkBuilder.addRecord(nowMs, mr)
                    }
                }
                is FrameDiffResult.DeltaEmitted -> {
                    for (delta in diff.deltas) {
                        chunkBuilder.addRecord(nowMs, delta)
                    }
                    for (mr in diff.maskRegions) {
                        chunkBuilder.addRecord(nowMs, mr)
                    }
                }
            }

            // Opt-in dirty tile capture ONLY when capture_mode == MOBILE_WIREFRAME_TILES (1)
            // and the full view hierarchy was inspected with resolved fail-closed bounds.
            if (chunkBuilder.captureMode == CaptureMode.MOBILE_WIREFRAME_TILES && !extracted.tilesUnsafeToCapture) {
                val winMeta = extracted.windows.firstOrNull()
                val decor = activity.window?.decorView
                if (winMeta != null && !winMeta.isSecure && decor != null) {
                    val density = activity.resources.displayMetrics.density.let { if (it.isFinite() && it > 0f) it else 1f }
                    val tileRect = DirtyTileRedactor.TileRectDp(
                        x = 0,
                        y = 0,
                        w = minOf(extracted.viewportW, 256),
                        h = minOf(extracted.viewportH, 256),
                    )
                    val tileFrame = tileCapture.captureDirtyTileFrame(
                        rootView = decor,
                        winId = winMeta.winId,
                        winFlags = winMeta.winFlags,
                        density = density,
                        maskedBoxes = extracted.maskedBoxes,
                        tileRectsDp = listOf(tileRect),
                    )
                    if (tileFrame != null) {
                        chunkBuilder.addRecord(nowMs, tileFrame)
                    }
                }
            }
            true
        }
    }

    private fun emitSessionMetaLocked(nowMs: Long, deviceFlags: Int) {
        val osVerSid = chunkBuilder.internString("Android ${Build.VERSION.RELEASE ?: Build.VERSION.SDK_INT}")
        val modelSid = chunkBuilder.internString("${Build.MANUFACTURER ?: "Android"} ${Build.MODEL ?: "Device"}".trim())
        val appVerSid = chunkBuilder.internString(resolveAppVersion())
        chunkBuilder.addRecord(
            nowMs,
            RecordPayload.SessionMeta(
                osVerSid = osVerSid,
                deviceModelSid = modelSid,
                appVerSid = appVerSid,
                totalRamMb = detectTotalRamMb(context),
                deviceFlags = deviceFlags,
                maskPolicy = policy.toWireBitmask(),
                clockSkewHintMs = 0L,
            ),
        )
    }

    private fun resolveAppVersion(): String {
        return try {
            val pi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.packageManager.getPackageInfo(
                    context.packageName,
                    android.content.pm.PackageManager.PackageInfoFlags.of(0L),
                )
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(context.packageName, 0)
            }
            pi.versionName ?: "0.0.0"
        } catch (_: Throwable) {
            "0.0.0"
        }
    }

    private fun flushChunksLocked(isFinal: Boolean): FlushedChunkDispatch? {
        if (circuitBreaker.isOpen) return null
        val built = try {
            chunkBuilder.sealChunk(nowMs = clockMs(), isFinal = isFinal, emitIfEmpty = false)
        } catch (t: Throwable) {
            circuitBreaker.recordFailure(t)
            return null
        } ?: return null

        lastFlushTsMs = clockMs()
        val spooled = spool.enqueue(built.wireBytes) ?: return null
        return FlushedChunkDispatch(
            chunk = spooled,
            triggerNativeUpload = (uploadMode == UploadMode.NATIVE),
            uploaderRef = uploader,
        )
    }

    private fun dispatchFlushedChunk(dispatch: FlushedChunkDispatch?) {
        if (dispatch == null) return
        if (dispatch.triggerNativeUpload) {
            dispatch.uploaderRef.triggerUploadAsync()
        } else {
            try {
                listener?.onReplayChunk(dispatch.chunk)
            } catch (_: Throwable) {
                // Isolate listener errors
            }
        }
    }

    private fun handleForeground(activity: Activity) {
        val statusToEmit: StatusSnapshot?
        synchronized(lock) {
            if (circuitBreaker.isOpen || (state != EngineState.ACTIVE && state != EngineState.PAUSED)) return
            val dec = throttle.onForegroundChanged(true)
            if (state == EngineState.PAUSED) {
                if (dec.level != DeviceThrottleController.ThrottleLevel.PAUSED) {
                    state = EngineState.ACTIVE
                    stateReason = null
                    dec.lifecycleTransition?.let { lc ->
                        chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                    }
                    scheduleTickerLocked()
                    statusToEmit = buildStatusSnapshotLocked()
                } else {
                    val nextReason = dec.reason ?: stateReason
                    if (nextReason != stateReason) {
                        stateReason = nextReason
                        statusToEmit = buildStatusSnapshotLocked()
                    } else {
                        statusToEmit = null
                    }
                }
            } else {
                dec.lifecycleTransition?.let { lc ->
                    chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                }
                statusToEmit = null
            }
        }
        statusToEmit?.let { notifyStatusChange(it) }
    }

    private fun handleBackground() {
        val statusToEmit: StatusSnapshot?
        var flushed: FlushedChunkDispatch? = null
        synchronized(lock) {
            if (circuitBreaker.isOpen || (state != EngineState.ACTIVE && state != EngineState.PAUSED)) return
            val wasActive = (state == EngineState.ACTIVE)
            val dec = throttle.onForegroundChanged(false)
            if (dec.shouldReleaseBuffers) {
                tileCapture.release()
            }
            cancelTickerLocked()
            if (!circuitBreaker.isOpen) {
                dec.lifecycleTransition?.let { lc ->
                    chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                }
            }
            if (wasActive || chunkBuilder.bufferedRecordCount > 0) {
                flushed = flushChunksLocked(isFinal = false)
            }
            if (circuitBreaker.isOpen) {
                statusToEmit = null
            } else if (wasActive) {
                state = EngineState.PAUSED
                stateReason = dec.reason ?: "background"
                statusToEmit = buildStatusSnapshotLocked()
            } else {
                state = EngineState.PAUSED
                val nextReason = dec.reason ?: stateReason ?: "background"
                if (nextReason != stateReason) {
                    stateReason = nextReason
                    statusToEmit = buildStatusSnapshotLocked()
                } else {
                    statusToEmit = null
                }
            }
        }
        dispatchFlushedChunk(flushed)
        statusToEmit?.let { notifyStatusChange(it) }
    }

    private fun handleViewportChange(vp: RecordPayload.ViewportEvent) {
        synchronized(lock) {
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            chunkBuilder.addRecord(clockMs(), vp)
            differ.forceKeyframe()
        }
    }

    private fun handleTrimMemory(level: Int) {
        val statusToEmit: StatusSnapshot?
        var flushed: FlushedChunkDispatch? = null
        synchronized(lock) {
            if (state != EngineState.ACTIVE && state != EngineState.PAUSED) return
            val prevLowRamMode = throttle.isLowRam ||
                throttle.currentDecision().maxNodesPerFrame <= DeviceThrottleController.LOW_RAM_MAX_NODES
            val dec = throttle.onTrimMemory(level)
            if (dec.shouldReleaseBuffers) {
                tileCapture.release()
                nodePool.clearAll()
                differ.reset()
            }
            if (circuitBreaker.isOpen) {
                return
            }
            if (state == EngineState.ACTIVE && dec.level == DeviceThrottleController.ThrottleLevel.PAUSED) {
                cancelTickerLocked()
                dec.lifecycleTransition?.let { lc ->
                    chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                }
                flushed = flushChunksLocked(isFinal = false)
                if (circuitBreaker.isOpen) {
                    statusToEmit = null
                } else {
                    state = EngineState.PAUSED
                    stateReason = dec.reason
                    statusToEmit = buildStatusSnapshotLocked()
                }
            } else if (state == EngineState.PAUSED && dec.level != DeviceThrottleController.ThrottleLevel.PAUSED) {
                state = EngineState.ACTIVE
                stateReason = null
                dec.lifecycleTransition?.let { lc ->
                    chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                }
                if (!sessionMetaEmitted) {
                    lifecycleTracker.markDirtyIfLive()
                }
                scheduleTickerLocked()
                statusToEmit = buildStatusSnapshotLocked()
            } else if (state == EngineState.ACTIVE) {
                dec.lifecycleTransition?.let { lc ->
                    chunkBuilder.addRecord(clockMs(), RecordPayload.LifecycleEvent(lc, 0L))
                }
                val nextLowRamMode = throttle.isLowRam ||
                    dec.maxNodesPerFrame <= DeviceThrottleController.LOW_RAM_MAX_NODES
                statusToEmit = if (dec.lifecycleTransition != null || nextLowRamMode != prevLowRamMode) {
                    buildStatusSnapshotLocked()
                } else {
                    null
                }
            } else {
                val nextReason = dec.reason ?: stateReason
                if (nextReason != stateReason) {
                    stateReason = nextReason
                    statusToEmit = buildStatusSnapshotLocked()
                } else {
                    statusToEmit = null
                }
            }
        }
        dispatchFlushedChunk(flushed)
        statusToEmit?.let { notifyStatusChange(it) }
    }

    private fun handleTouchEvent(tsMs: Long, touch: RecordPayload.TouchEvent) {
        synchronized(lock) {
            if (state != EngineState.ACTIVE || circuitBreaker.isOpen) return
            chunkBuilder.addRecord(tsMs, touch)
        }
    }

    private fun handleCircuitBreakerTrip() {
        val statusToEmit: StatusSnapshot
        synchronized(lock) {
            cancelTickerLocked()
            lifecycleTracker.unregister()
            tileCapture.release()
            nodePool.clearAll()
            differ.reset()
            state = EngineState.ERROR
            stateReason = "circuit_breaker_tripped"
            statusToEmit = buildStatusSnapshotLocked()
        }
        notifyStatusChange(statusToEmit)
    }

    private fun scheduleTickerLocked() {
        if (tickerScheduled || state != EngineState.ACTIVE || circuitBreaker.isOpen) return
        val handler = mainHandler ?: return
        val decision = throttle.currentDecision()
        if (decision.level == DeviceThrottleController.ThrottleLevel.PAUSED) return
        val delayMs = decision.captureIntervalMs.coerceIn(50L, 10_000L)
        tickerGeneration++
        val expectedGen = tickerGeneration
        val runnable = object : Runnable {
            override fun run() {
                runCaptureTick(expectedGen, this)
            }
        }
        activeTickerRunnable = runnable
        tickerScheduled = true
        if (!handler.postDelayed(runnable, delayMs)) {
            activeTickerRunnable = null
            tickerScheduled = false
        }
    }

    private fun cancelTickerLocked() {
        tickerGeneration++
        tickerScheduled = false
        activeTickerRunnable?.let { mainHandler?.removeCallbacks(it) }
        activeTickerRunnable = null
    }

    private fun buildStatusSnapshotLocked(): StatusSnapshot {
        val spoolStats = spool.stats()
        val tripped = circuitBreaker.isOpen
        val effectiveState = if (tripped) EngineState.ERROR else state
        val effectiveReason = if (tripped) "circuit_breaker_tripped" else stateReason
        return StatusSnapshot(
            available = true,
            state = effectiveState.wireName,
            active = effectiveState == EngineState.ACTIVE,
            paused = effectiveState == EngineState.PAUSED,
            reason = effectiveReason,
            sessionId = activeSessionId,
            windowId = activeWindowId,
            captureMode = chunkBuilder.captureMode.wireName,
            platform = Platform.RN_ANDROID.wireName,
            circuitBreakerTripped = tripped,
            consecutiveErrors = circuitBreaker.failureCount,
            bufferedRecords = chunkBuilder.bufferedRecordCount,
            spooledChunks = spoolStats.chunkCount,
            spooledBytes = spoolStats.totalBytes.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(),
            lowRamMode = throttle.isLowRam || throttle.currentDecision().maxNodesPerFrame <= DeviceThrottleController.LOW_RAM_MAX_NODES,
            framesDropped = differ.droppedFramesTotal.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(),
        )
    }

    private fun notifyStatusChange(snapshot: StatusSnapshot) {
        try {
            listener?.onReplayStatusChange(snapshot)
        } catch (_: Throwable) {
            // Isolate listener errors
        }
    }

    private fun notifyError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) {
        try {
            listener?.onReplayError(code, message, fatal, consecutiveErrors)
        } catch (_: Throwable) {
            // Isolate listener errors
        }
    }

    private fun createUploader(targetSpool: AtomicDiskSpool): RtrpHttpUploader = RtrpHttpUploader(
        spool = targetSpool,
        clockMs = clockMs,
        onUploadError = { code, message ->
            notifyError(code, message, fatal = false, consecutiveErrors = circuitBreaker.failureCount)
        },
    )
}
