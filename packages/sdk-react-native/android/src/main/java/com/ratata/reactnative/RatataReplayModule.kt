package com.ratata.reactnative

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.ratata.replay.core.AtomicDiskSpool
import com.ratata.replay.core.CaptureMode
import com.ratata.replay.core.Compression
import com.ratata.replay.core.DeviceThrottleController
import com.ratata.replay.core.MaskPolicyConfig
import com.ratata.replay.core.Rfc4648Encoder
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.WireframeTreeDiffer
import java.util.concurrent.atomic.AtomicInteger

/**
 * Factory for RN `WritableMap` / `WritableArray` objects.
 * Defaults to `Arguments.createMap()` / `Arguments.createArray()` in production, and allows
 * pure-Java injection (`JavaOnlyMap`/`JavaOnlyArray`) in Robolectric JVM unit tests without JNI.
 */
internal interface BridgeWritableFactory {
    fun createMap(): WritableMap
    fun createArray(): WritableArray

    object Default : BridgeWritableFactory {
        override fun createMap(): WritableMap = Arguments.createMap()
        override fun createArray(): WritableArray = Arguments.createArray()
    }
}

/**
 * React Native native module (`NAME = "RatataReplay"`) implementing the LOCKED 13-method
 * Cross-Platform Native Bridge Contract v1 (`SCOPE.md` §2) + EventEmitter methods and events.
 *
 * Every `@ReactMethod` is guarded with `try/catch(Throwable)` so native replay errors can NEVER
 * crash the host React Native application.
 */
class RatataReplayModule internal constructor(
    private val reactContext: ReactApplicationContext,
    val engine: AndroidReplayEngine,
    private val writableFactory: BridgeWritableFactory,
    private val eventSink: ((eventName: String, params: WritableMap) -> Unit)?,
) : ReactContextBaseJavaModule(reactContext) {

    constructor(reactContext: ReactApplicationContext) : this(
        reactContext = reactContext,
        engine = AndroidReplayEngine(reactContext),
        writableFactory = BridgeWritableFactory.Default,
        eventSink = null,
    )

    companion object {
        const val NAME = "RatataReplay"
        const val EVENT_REPLAY_CHUNK = "onReplayChunk"
        const val EVENT_REPLAY_STATUS_CHANGE = "onReplayStatusChange"
        const val EVENT_REPLAY_ERROR = "onReplayError"
    }

    private val listenerCount = AtomicInteger(0)

    init {
        engine.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: AtomicDiskSpool.SpooledChunk) {
                    emitEvent(EVENT_REPLAY_CHUNK, spooledChunkToMap(chunk))
                }

                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    emitEvent(EVENT_REPLAY_STATUS_CHANGE, statusToMap(status))
                }

                override fun onReplayError(
                    code: String,
                    message: String,
                    fatal: Boolean,
                    consecutiveErrors: Int,
                ) {
                    val map = writableFactory.createMap().apply {
                        putString("code", code)
                        putString("message", message)
                        putBoolean("fatal", fatal)
                        putInt("consecutiveErrors", consecutiveErrors)
                    }
                    emitEvent(EVENT_REPLAY_ERROR, map)
                }
            },
        )
    }

    override fun getName(): String = NAME

    // 1. isAvailable(): boolean (sync; never throws)
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun isAvailable(): Boolean = true

    // 2. getStatus(): Promise<NativeReplayStatusSnapshot>
    @ReactMethod
    fun getStatus(promise: Promise) {
        try {
            promise.resolve(statusToMap(engine.getStatus()))
        } catch (t: Throwable) {
            promise.reject("E_RATATA_STATUS", t.message ?: "failed to read replay status", t)
        }
    }

    // 3. startCapture(config: NativeStartCaptureConfig): Promise<boolean>
    @ReactMethod
    fun startCapture(config: ReadableMap?, promise: Promise) {
        try {
            val parsed = parseStartConfig(config)
            val currentAct = try {
                reactContext.currentActivity
            } catch (_: Throwable) {
                null
            }
            val started = engine.startCapture(parsed, currentAct)
            promise.resolve(started)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_START", t.message ?: "failed to start replay capture", t)
        }
    }

    // 4. stopCapture(isFinal: boolean): Promise<boolean>
    @ReactMethod
    fun stopCapture(isFinal: Boolean, promise: Promise) {
        try {
            val stopped = engine.stopCapture(isFinal)
            promise.resolve(stopped)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_STOP", t.message ?: "failed to stop replay capture", t)
        }
    }

    // 5. pauseCapture(reason: string): Promise<void>
    @ReactMethod
    fun pauseCapture(reason: String?, promise: Promise) {
        try {
            engine.pauseCapture(reason ?: "manual")
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_PAUSE", t.message ?: "failed to pause replay capture", t)
        }
    }

    // 6. resumeCapture(): Promise<void>
    @ReactMethod
    fun resumeCapture(promise: Promise) {
        try {
            engine.resumeCapture()
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_RESUME", t.message ?: "failed to resume replay capture", t)
        }
    }

    // 7. setSessionContext(ctx: NativeSessionContext): Promise<void>
    @ReactMethod
    fun setSessionContext(ctx: ReadableMap?, promise: Promise) {
        try {
            if (ctx != null) {
                val update = AndroidReplayEngine.SessionContextUpdate(
                    sessionId = ctx.optString("sessionId", RtrpConstants.ZERO_UUID),
                    windowId = ctx.optString("windowId", RtrpConstants.ZERO_UUID),
                    distinctId = ctx.optNullableString("distinctId"),
                    apiKey = ctx.optNullableString("apiKey"),
                    host = ctx.optNullableString("host"),
                    initialChunkSeq = ctx.optLong("initialChunkSeq", 0L),
                    identityEpoch = ctx.optLong("identityEpoch", 0L),
                )
                engine.setSessionContext(update)
            }
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_SESSION_CTX", t.message ?: "failed to update session context", t)
        }
    }

    // 8. setMaskRules(rules: NativeMaskRules): Promise<void>
    @ReactMethod
    fun setMaskRules(rules: ReadableMap?, promise: Promise) {
        try {
            if (rules != null) {
                val policy = MaskPolicyConfig(
                    maskAllTextInputs = rules.optBoolean("maskAllTextInputs", true),
                    maskAllText = rules.optBoolean("maskAllText", false),
                    maskAllImages = rules.optBoolean("maskAllImages", false),
                    piiScrubber = rules.optBoolean("piiScrubber", true),
                    maskNativeIdPrefix = rules.optString("maskNativeIdPrefix", MaskPolicyConfig.DEFAULT_MASK_PREFIX),
                    unmaskNativeIdPrefix = rules.optString("unmaskNativeIdPrefix", MaskPolicyConfig.DEFAULT_UNMASK_PREFIX),
                )
                engine.setMaskRules(policy)
            }
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_MASK_RULES", t.message ?: "failed to set mask rules", t)
        }
    }

    // 9. flushChunks(isFinal: boolean): Promise<number>
    @ReactMethod
    fun flushChunks(isFinal: Boolean, promise: Promise) {
        try {
            val count = engine.flushChunks(isFinal)
            promise.resolve(count)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_FLUSH", t.message ?: "failed to flush chunks", t)
        }
    }

    // 10. drainSpool(maxChunks: number): Promise<ReadonlyArray<NativeSpooledChunk>>
    @ReactMethod
    fun drainSpool(maxChunks: Int, promise: Promise) {
        try {
            val chunks = engine.drainSpool(maxChunks)
            val arr = writableFactory.createArray()
            for (c in chunks) {
                arr.pushMap(spooledChunkToMap(c))
            }
            promise.resolve(arr)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_DRAIN", t.message ?: "failed to drain spool", t)
        }
    }

    // 11. ackSpoolChunk(chunkId: string): Promise<boolean>
    @ReactMethod
    fun ackSpoolChunk(chunkId: String?, promise: Promise) {
        try {
            val acked = if (!chunkId.isNullOrEmpty()) engine.ackSpoolChunk(chunkId) else false
            promise.resolve(acked)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_ACK", t.message ?: "failed to ack spooled chunk", t)
        }
    }

    // 12. recordNavigation(route: string, prevRoute: string, navType: string): Promise<void>
    @ReactMethod
    fun recordNavigation(route: String?, prevRoute: String?, navType: String?, promise: Promise) {
        try {
            engine.recordNavigation(route ?: "", prevRoute ?: "", navType ?: "push")
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_NAV", t.message ?: "failed to record navigation", t)
        }
    }

    // 13. recordCustomMarker(eventUuid: string, eventName: string): Promise<void>
    @ReactMethod
    fun recordCustomMarker(eventUuid: String?, eventName: String?, promise: Promise) {
        try {
            engine.recordCustomMarker(eventUuid ?: RtrpConstants.ZERO_UUID, eventName ?: "")
            promise.resolve(null)
        } catch (t: Throwable) {
            promise.reject("E_RATATA_MARKER", t.message ?: "failed to record custom marker", t)
        }
    }

    // 14. RN NativeEventEmitter contract
    @ReactMethod
    fun addListener(eventName: String?) {
        try {
            listenerCount.incrementAndGet()
        } catch (_: Throwable) {
            // Never throw
        }
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        try {
            listenerCount.updateAndGet { (it - count).coerceAtLeast(0) }
        } catch (_: Throwable) {
            // Never throw
        }
    }

    override fun invalidate() {
        try {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
        } catch (_: Throwable) {
            // Safe shutdown
        }
        super.invalidate()
    }

    private fun emitEvent(eventName: String, params: WritableMap) {
        try {
            if (eventSink != null) {
                eventSink.invoke(eventName, params)
                return
            }
            if (listenerCount.get() <= 0) return
            if (reactContext.hasActiveReactInstance()) {
                reactContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(eventName, params)
            }
        } catch (_: Throwable) {
            // Never crash host app on JS bridge emit error
        }
    }

    private fun statusToMap(s: AndroidReplayEngine.StatusSnapshot): WritableMap =
        writableFactory.createMap().apply {
            putBoolean("available", s.available)
            putString("state", s.state)
            putBoolean("active", s.active)
            putBoolean("paused", s.paused)
            if (s.reason != null) putString("reason", s.reason)
            if (s.sessionId != null) putString("sessionId", s.sessionId) else putNull("sessionId")
            if (s.windowId != null) putString("windowId", s.windowId) else putNull("windowId")
            putString("captureMode", s.captureMode)
            putString("platform", s.platform)
            putBoolean("circuitBreakerTripped", s.circuitBreakerTripped)
            putInt("consecutiveErrors", s.consecutiveErrors)
            putInt("bufferedRecords", s.bufferedRecords)
            putInt("spooledChunks", s.spooledChunks)
            putInt("spooledBytes", s.spooledBytes)
            putBoolean("lowRamMode", s.lowRamMode)
            putInt("framesDropped", s.framesDropped)
        }

    private fun spooledChunkToMap(chunk: AtomicDiskSpool.SpooledChunk): WritableMap =
        writableFactory.createMap().apply {
            putString("chunkId", chunk.chunkId)
            putString("sessionId", chunk.sessionId)
            putString("windowId", chunk.windowId)
            putDouble("chunkSeq", chunk.chunkSeq.toDouble())
            putInt("byteLength", chunk.byteLength)
            putBoolean("hasFullSnapshot", chunk.hasFullSnapshot)
            putBoolean("isFinal", chunk.isFinal)
            putString("payloadBase64", Rfc4648Encoder.encodeBytesToString(chunk.payload))
        }

    private fun parseStartConfig(cfg: ReadableMap?): AndroidReplayEngine.StartCaptureConfig {
        if (cfg == null) {
            return AndroidReplayEngine.StartCaptureConfig(sessionId = RtrpConstants.ZERO_UUID)
        }
        val modeRaw = cfg.optString("captureMode", "mobile_wireframe")
        val captureMode = when (modeRaw) {
            "mobile_wireframe_tiles" -> CaptureMode.MOBILE_WIREFRAME_TILES
            else -> CaptureMode.MOBILE_WIREFRAME
        }
        val compRaw = cfg.optString("compression", "deflate_raw")
        val compression = when (compRaw) {
            "none" -> Compression.NONE
            "zstd" -> Compression.ZSTD
            "gzip" -> Compression.GZIP
            else -> Compression.DEFLATE_RAW
        }
        return AndroidReplayEngine.StartCaptureConfig(
            sessionId = cfg.optString("sessionId", RtrpConstants.ZERO_UUID),
            windowId = cfg.optString("windowId", RtrpConstants.ZERO_UUID),
            apiKey = cfg.optString("apiKey", ""),
            host = cfg.optString("host", ""),
            initialChunkSeq = cfg.optLong("initialChunkSeq", 0L),
            captureMode = captureMode,
            compression = compression,
            maskAllTextInputs = cfg.optBoolean("maskAllTextInputs", true),
            maskAllText = cfg.optBoolean("maskAllText", false),
            maskAllImages = cfg.optBoolean("maskAllImages", false),
            piiScrubber = cfg.optBoolean("piiScrubber", true),
            flushIntervalMs = cfg.optLong("flushIntervalMs", 5_000L),
            maxNodesPerFrame = cfg.optInt("maxNodesPerFrame", WireframeTreeDiffer.DEFAULT_MAX_NODES),
            maxTreeDepth = cfg.optInt("maxTreeDepth", WireframeTreeDiffer.DEFAULT_MAX_DEPTH),
            maxWalkBudgetMs = cfg.optLong("maxWalkBudgetMs", 4L),
            throttleMs = cfg.optLong("throttleMs", DeviceThrottleController.DEFAULT_NORMAL_INTERVAL_MS),
            maxSpoolBytes = cfg.optInt("maxSpoolBytes", AtomicDiskSpool.DEFAULT_MAX_BYTES),
            sdkVersion = cfg.optString("sdkVersion", RtrpConstants.DEFAULT_SDK_VER),
            uploadMode = AndroidReplayEngine.UploadMode.parse(cfg.optNullableString("uploadMode")),
        )
    }

    private fun ReadableMap.optString(key: String, default: String): String =
        if (hasKey(key) && !isNull(key)) (getString(key) ?: default) else default

    private fun ReadableMap.optNullableString(key: String): String? =
        if (hasKey(key) && !isNull(key)) getString(key) else null

    private fun ReadableMap.optBoolean(key: String, default: Boolean): Boolean =
        if (hasKey(key) && !isNull(key)) getBoolean(key) else default

    private fun ReadableMap.optInt(key: String, default: Int): Int =
        if (hasKey(key) && !isNull(key)) getDouble(key).toInt() else default

    private fun ReadableMap.optLong(key: String, default: Long): Long =
        if (hasKey(key) && !isNull(key)) getDouble(key).toLong() else default
}
