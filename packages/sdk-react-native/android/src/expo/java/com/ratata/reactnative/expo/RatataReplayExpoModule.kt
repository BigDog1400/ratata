package com.ratata.reactnative.expo

import com.ratata.reactnative.AndroidReplayEngine
import com.ratata.replay.core.AtomicDiskSpool
import com.ratata.replay.core.CaptureMode
import com.ratata.replay.core.Compression
import com.ratata.replay.core.DeviceThrottleController
import com.ratata.replay.core.MaskPolicyConfig
import com.ratata.replay.core.Rfc4648Encoder
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.WireframeTreeDiffer
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Conditional Expo Modules Core adapter (`Name("RatataReplay")`) compiled ONLY when
 * `:expo-modules-core` is present in the host Expo application (`android/build.gradle`).
 *
 * Delegates all 13 locked Cross-Platform Native Bridge Contract v1 methods and events
 * directly to [AndroidReplayEngine].
 */
class RatataReplayExpoModule : Module() {
    @Volatile
    private var engineInstance: AndroidReplayEngine? = null

    @Synchronized
    private fun requireEngine(): AndroidReplayEngine {
        val existing = engineInstance
        if (existing != null) return existing
        val ctx = appContext.reactContext
            ?: throw IllegalStateException("React context unavailable")
        val created = AndroidReplayEngine(ctx)
        created.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: AtomicDiskSpool.SpooledChunk) {
                    sendEvent("onReplayChunk", spooledChunkToMap(chunk))
                }

                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    sendEvent("onReplayStatusChange", statusToMap(status))
                }

                override fun onReplayError(
                    code: String,
                    message: String,
                    fatal: Boolean,
                    consecutiveErrors: Int,
                ) {
                    sendEvent(
                        "onReplayError",
                        mapOf(
                            "code" to code,
                            "message" to message,
                            "fatal" to fatal,
                            "consecutiveErrors" to consecutiveErrors,
                        ),
                    )
                }
            },
        )
        engineInstance = created
        return created
    }

    override fun definition() = ModuleDefinition {
        Name("RatataReplay")

        Events("onReplayChunk", "onReplayStatusChange", "onReplayError")

        Function("isAvailable") {
            true
        }

        AsyncFunction("getStatus") {
            statusToMap(requireEngine().getStatus())
        }

        AsyncFunction("startCapture") { config: Map<String, Any?> ->
            val parsed = parseStartConfig(config)
            requireEngine().startCapture(parsed, appContext.currentActivity)
        }

        AsyncFunction("stopCapture") { isFinal: Boolean ->
            requireEngine().stopCapture(isFinal)
        }

        AsyncFunction("pauseCapture") { reason: String? ->
            requireEngine().pauseCapture(reason ?: "manual")
        }

        AsyncFunction("resumeCapture") {
            requireEngine().resumeCapture()
        }

        AsyncFunction("setSessionContext") { ctx: Map<String, Any?> ->
            requireEngine().setSessionContext(
                AndroidReplayEngine.SessionContextUpdate(
                    sessionId = (ctx["sessionId"] as? String) ?: RtrpConstants.ZERO_UUID,
                    windowId = (ctx["windowId"] as? String) ?: RtrpConstants.ZERO_UUID,
                    distinctId = ctx["distinctId"] as? String,
                    apiKey = ctx["apiKey"] as? String,
                    host = ctx["host"] as? String,
                    initialChunkSeq = (ctx["initialChunkSeq"] as? Number)?.toLong() ?: 0L,
                    identityEpoch = (ctx["identityEpoch"] as? Number)?.toLong() ?: 0L,
                ),
            )
        }

        AsyncFunction("setMaskRules") { rules: Map<String, Any?> ->
            requireEngine().setMaskRules(
                MaskPolicyConfig(
                    maskAllTextInputs = (rules["maskAllTextInputs"] as? Boolean) ?: true,
                    maskAllText = (rules["maskAllText"] as? Boolean) ?: false,
                    maskAllImages = (rules["maskAllImages"] as? Boolean) ?: false,
                    piiScrubber = (rules["piiScrubber"] as? Boolean) ?: true,
                    maskNativeIdPrefix = (rules["maskNativeIdPrefix"] as? String) ?: MaskPolicyConfig.DEFAULT_MASK_PREFIX,
                    unmaskNativeIdPrefix = (rules["unmaskNativeIdPrefix"] as? String) ?: MaskPolicyConfig.DEFAULT_UNMASK_PREFIX,
                ),
            )
        }

        AsyncFunction("flushChunks") { isFinal: Boolean ->
            requireEngine().flushChunks(isFinal)
        }

        AsyncFunction("drainSpool") { maxChunks: Int ->
            requireEngine().drainSpool(maxChunks).map { spooledChunkToMap(it) }
        }

        AsyncFunction("ackSpoolChunk") { chunkId: String ->
            requireEngine().ackSpoolChunk(chunkId)
        }

        AsyncFunction("recordNavigation") { route: String, prevRoute: String, navType: String ->
            requireEngine().recordNavigation(route, prevRoute, navType)
        }

        AsyncFunction("recordCustomMarker") { eventUuid: String, eventName: String ->
            requireEngine().recordCustomMarker(eventUuid, eventName)
        }

        OnDestroy {
            teardownEngine()
        }
    }

    @Synchronized
    private fun teardownEngine() {
        try {
            engineInstance?.stopCapture(isFinal = false)
            engineInstance?.getUploader()?.shutdown()
        } catch (_: Throwable) {
            // Safe teardown
        }
        engineInstance = null
    }

    private fun statusToMap(s: AndroidReplayEngine.StatusSnapshot): Map<String, Any?> {
        val m = LinkedHashMap<String, Any?>()
        m["available"] = s.available
        m["state"] = s.state
        m["active"] = s.active
        m["paused"] = s.paused
        if (s.reason != null) m["reason"] = s.reason
        m["sessionId"] = s.sessionId
        m["windowId"] = s.windowId
        m["captureMode"] = s.captureMode
        m["platform"] = s.platform
        m["circuitBreakerTripped"] = s.circuitBreakerTripped
        m["consecutiveErrors"] = s.consecutiveErrors
        m["bufferedRecords"] = s.bufferedRecords
        m["spooledChunks"] = s.spooledChunks
        m["spooledBytes"] = s.spooledBytes
        m["lowRamMode"] = s.lowRamMode
        m["framesDropped"] = s.framesDropped
        return m
    }

    private fun spooledChunkToMap(chunk: AtomicDiskSpool.SpooledChunk): Map<String, Any?> = mapOf(
        "chunkId" to chunk.chunkId,
        "sessionId" to chunk.sessionId,
        "windowId" to chunk.windowId,
        "chunkSeq" to chunk.chunkSeq.toDouble(),
        "byteLength" to chunk.byteLength,
        "hasFullSnapshot" to chunk.hasFullSnapshot,
        "isFinal" to chunk.isFinal,
        "payloadBase64" to Rfc4648Encoder.encodeBytesToString(chunk.payload),
    )

    private fun parseStartConfig(cfg: Map<String, Any?>): AndroidReplayEngine.StartCaptureConfig {
        val mode = when (cfg["captureMode"] as? String) {
            "mobile_wireframe_tiles" -> CaptureMode.MOBILE_WIREFRAME_TILES
            else -> CaptureMode.MOBILE_WIREFRAME
        }
        val comp = when (cfg["compression"] as? String) {
            "none" -> Compression.NONE
            "zstd" -> Compression.ZSTD
            "gzip" -> Compression.GZIP
            else -> Compression.DEFLATE_RAW
        }
        return AndroidReplayEngine.StartCaptureConfig(
            sessionId = (cfg["sessionId"] as? String) ?: RtrpConstants.ZERO_UUID,
            windowId = (cfg["windowId"] as? String) ?: RtrpConstants.ZERO_UUID,
            apiKey = (cfg["apiKey"] as? String) ?: "",
            host = (cfg["host"] as? String) ?: "",
            initialChunkSeq = (cfg["initialChunkSeq"] as? Number)?.toLong() ?: 0L,
            captureMode = mode,
            compression = comp,
            maskAllTextInputs = (cfg["maskAllTextInputs"] as? Boolean) ?: true,
            maskAllText = (cfg["maskAllText"] as? Boolean) ?: false,
            maskAllImages = (cfg["maskAllImages"] as? Boolean) ?: false,
            piiScrubber = (cfg["piiScrubber"] as? Boolean) ?: true,
            flushIntervalMs = (cfg["flushIntervalMs"] as? Number)?.toLong() ?: 5_000L,
            maxNodesPerFrame = (cfg["maxNodesPerFrame"] as? Number)?.toInt() ?: WireframeTreeDiffer.DEFAULT_MAX_NODES,
            maxTreeDepth = (cfg["maxTreeDepth"] as? Number)?.toInt() ?: WireframeTreeDiffer.DEFAULT_MAX_DEPTH,
            maxWalkBudgetMs = (cfg["maxWalkBudgetMs"] as? Number)?.toLong() ?: 4L,
            throttleMs = (cfg["throttleMs"] as? Number)?.toLong() ?: DeviceThrottleController.DEFAULT_NORMAL_INTERVAL_MS,
            maxSpoolBytes = (cfg["maxSpoolBytes"] as? Number)?.toInt() ?: AtomicDiskSpool.DEFAULT_MAX_BYTES,
            sdkVersion = (cfg["sdkVersion"] as? String) ?: RtrpConstants.DEFAULT_SDK_VER,
            uploadMode = AndroidReplayEngine.UploadMode.parse(cfg["uploadMode"] as? String),
        )
    }
}
