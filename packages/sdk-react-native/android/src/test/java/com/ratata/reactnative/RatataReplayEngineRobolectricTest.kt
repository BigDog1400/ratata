package com.ratata.reactnative

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.ratata.replay.core.DeviceThrottleController
import com.ratata.replay.core.LifecycleState
import com.ratata.replay.core.Platform
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpCodec
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.RtrpPayload
import com.ratata.replay.core.RtrpPrivacyVerifier
import com.ratata.replay.core.RtrpVarint
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RatataReplayEngineRobolectricTest {

    private class TestPromise : Promise {
        var resolved: Any? = null
        var rejectedCode: String? = null
        var rejectedMessage: String? = null
        var settled: Boolean = false

        override fun resolve(value: Any?) {
            resolved = value
            settled = true
        }

        override fun reject(code: String, message: String?) {
            rejectedCode = code
            rejectedMessage = message
            settled = true
        }

        override fun reject(code: String, throwable: Throwable?) {
            rejectedCode = code
            rejectedMessage = throwable?.message
            settled = true
        }

        override fun reject(code: String, message: String?, throwable: Throwable?) {
            rejectedCode = code
            rejectedMessage = message ?: throwable?.message
            settled = true
        }

        override fun reject(throwable: Throwable) {
            rejectedCode = "ERR"
            rejectedMessage = throwable.message
            settled = true
        }

        override fun reject(throwable: Throwable, userInfo: WritableMap) = reject(throwable)
        override fun reject(code: String, userInfo: WritableMap) = reject(code, userInfo.toString())
        override fun reject(code: String, throwable: Throwable?, userInfo: WritableMap) = reject(code, throwable)
        override fun reject(code: String, message: String?, userInfo: WritableMap) = reject(code, message)
        override fun reject(code: String?, message: String?, throwable: Throwable?, userInfo: WritableMap?) =
            reject(code ?: "ERR", message, throwable)

        @Deprecated("Deprecated in RN Promise")
        override fun reject(message: String) = reject("ERR", message)
    }

    private data class RecordedHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    /**
     * Minimal pure-Java HTTP/1.1 local loopback server over `java.net.ServerSocket`
     * (Android bootclasspath compatible) for genuine binary RTRP ingest verification.
     */
    private class LocalBinaryHttpServer {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        val statusCode = AtomicInteger(202)
        @Volatile
        var retryAfter: String? = null
        @Volatile
        var onRequestReceived: ((requestIndex: Int) -> Unit)? = null
        val requests = CopyOnWriteArrayList<RecordedHttpRequest>()

        val port: Int get() = socket.localPort

        private val thread = Thread({
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Throwable) {
                    break
                }
                try {
                    client.use { s ->
                        val input = BufferedInputStream(s.getInputStream())
                        val requestLine = readAsciiLine(input) ?: return@use
                        val parts = requestLine.split(" ")
                        val method = parts.getOrElse(0) { "" }
                        val path = parts.getOrElse(1) { "" }

                        val headers = LinkedHashMap<String, String>()
                        var contentLen = 0
                        while (true) {
                            val line = readAsciiLine(input) ?: break
                            if (line.isEmpty()) break
                            val colon = line.indexOf(':')
                            if (colon > 0) {
                                val k = line.substring(0, colon).trim().lowercase()
                                val v = line.substring(colon + 1).trim()
                                headers[k] = v
                                if (k == "content-length") {
                                    contentLen = v.toIntOrNull() ?: 0
                                }
                            }
                        }

                        val body = ByteArray(contentLen)
                        var read = 0
                        while (read < contentLen) {
                            val n = input.read(body, read, contentLen - read)
                            if (n <= 0) break
                            read += n
                        }
                        val reqIdx = requests.size
                        requests.add(RecordedHttpRequest(method, path, headers, body.copyOf(read)))
                        onRequestReceived?.invoke(reqIdx)

                        val code = statusCode.get()
                        val respBody = """{"accepted":true}""".encodeToByteArray()
                        val out = s.getOutputStream()
                        val hdr = buildString {
                            append("HTTP/1.1 $code OK\r\n")
                            append("Content-Type: application/json\r\n")
                            append("Content-Length: ${respBody.size}\r\n")
                            retryAfter?.let { append("Retry-After: $it\r\n") }
                            append("Connection: close\r\n\r\n")
                        }
                        out.write(hdr.encodeToByteArray())
                        out.write(respBody)
                        out.flush()
                    }
                } catch (_: Throwable) {
                    // Ignore test shutdown socket errors
                }
            }
        }, "ratata-test-http-server").apply { isDaemon = true }

        fun start() = thread.start()

        fun stop() {
            running.set(false)
            try {
                socket.close()
            } catch (_: Throwable) {
                // Ignore
            }
        }

        private fun readAsciiLine(input: BufferedInputStream): String? {
            val buf = ByteArrayOutputStream(64)
            var prev = -1
            while (true) {
                val b = input.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString("US-ASCII")
                if (b == '\n'.code) {
                    val bytes = buf.toByteArray()
                    val end = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, end, Charsets.US_ASCII)
                }
                buf.write(b)
                prev = b
            }
        }
    }

    private val javaOnlyFactory = object : BridgeWritableFactory {
        override fun createMap(): WritableMap = JavaOnlyMap()
        override fun createArray(): WritableArray = JavaOnlyArray()
    }

    /** Pure-Kotlin RFC 4648 decoder for verifying bridge payloadBase64 without platform codecs. */
    private fun decodeRfc4648(encoded: String): ByteArray {
        if (encoded.isEmpty()) return ByteArray(0)
        val out = ByteArrayOutputStream((encoded.length * 3) / 4)
        var i = 0
        while (i < encoded.length) {
            val c0 = rfc4648Val(encoded[i++])
            val c1 = rfc4648Val(encoded[i++])
            val ch2 = encoded[i++]
            val ch3 = encoded[i++]
            val c2 = if (ch2 == '=') 0 else rfc4648Val(ch2)
            val c3 = if (ch3 == '=') 0 else rfc4648Val(ch3)
            val triple = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
            out.write((triple ushr 16) and 0xFF)
            if (ch2 != '=') out.write((triple ushr 8) and 0xFF)
            if (ch3 != '=') out.write(triple and 0xFF)
        }
        return out.toByteArray()
    }

    private fun rfc4648Val(c: Char): Int = when (c) {
        in 'A'..'Z' -> c - 'A'
        in 'a'..'z' -> c - 'a' + 26
        in '0'..'9' -> c - '0' + 52
        '+' -> 62
        '/' -> 63
        else -> throw IllegalArgumentException("invalid RFC4648 char: $c")
    }

    @Test
    fun endToEndCaptureSessionSwitchAndRawBinaryHttpUploadAgainstLocalServer() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(activity).apply { text = "Checkout Summary" })
        root.addView(
            EditText(activity).apply {
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                setText("TOP_SECRET_CANARY_999")
            },
        )
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val server = LocalBinaryHttpServer()
        server.start()

        val spoolDir = File(activity.cacheDir, "ratata_e2e_${System.nanoTime()}")
        var fakeClockMs = 1766289600000L
        try {
            val host = "http://127.0.0.1:${server.port}"
            val apiKey = "rat_pk_0123456789abcdef0123456789abcdef"
            val session1 = "01941234-5678-7000-8000-000000000301"
            val session2 = "01941234-5678-7000-8000-000000000302"

            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )

            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = session1,
                        windowId = RtrpConstants.ZERO_UUID,
                        apiKey = apiKey,
                        host = host,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = activity,
                ),
            )

            assertTrue(engine.captureFrameNow(activity))
            fakeClockMs += 500L
            engine.recordNavigation("/checkout", "/cart", "push")
            engine.recordCustomMarker("01941234-5678-7000-8000-0000000003ff", "checkout_viewed")

            // Switching session MUST seal prior session chunk with is_final = true and reset chunkSeq!
            fakeClockMs += 500L
            engine.setSessionContext(
                AndroidReplayEngine.SessionContextUpdate(
                    sessionId = session2,
                    windowId = RtrpConstants.ZERO_UUID,
                    initialChunkSeq = 0L,
                ),
            )

            val spooledAfterSwitch = engine.drainSpool(10)
            assertEquals(1, spooledAfterSwitch.size)
            assertEquals(session1, spooledAfterSwitch[0].sessionId)
            assertEquals(0L, spooledAfterSwitch[0].chunkSeq)
            assertTrue("session switch must seal prior chunk with is_final=true", spooledAfterSwitch[0].isFinal)
            assertTrue(spooledAfterSwitch[0].hasFullSnapshot)

            // Verify raw binary chunk decodes cleanly & leaks zero secret password canaries
            val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(
                spooledAfterSwitch[0].payload,
                listOf("TOP_SECRET_CANARY_999"),
            )
            assertTrue("privacy violation: ${privacyRes.violations}", privacyRes.ok)

            // Capture a frame on session2 and flush
            fakeClockMs += 500L
            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = false))
            assertEquals(2, engine.drainSpool(10).size)

            // Test HTTP 429 Retry-After keeps chunks in spool and sets backoff
            server.statusCode.set(429)
            server.retryAfter = "7"
            val summary429 = engine.getUploader().drainPendingNow(10)
            assertEquals(0, summary429.uploadedCount)
            assertEquals(2, summary429.deferredCount)
            assertEquals(2, engine.drainSpool(10).size)
            assertTrue(engine.getUploader().backoffUntilMs >= fakeClockMs + 7_000L)

            // Advance clock past Retry-After and switch server to 202 Accepted
            fakeClockMs += 8_000L
            server.statusCode.set(202)
            server.retryAfter = null
            server.requests.clear()

            val summary202 = engine.getUploader().drainPendingNow(10)
            assertEquals(2, summary202.uploadedCount)
            assertEquals(0, engine.drainSpool(10).size)
            assertEquals(2, server.requests.size)

            val req0 = server.requests[0]
            val req1 = server.requests[1]
            assertEquals("POST", req0.method)
            assertEquals("/api/v1/replay/ingest", req0.path)
            assertEquals(RtrpHttpUploader.CONTENT_TYPE_RTRP, req0.headers["content-type"])
            assertEquals(apiKey, req0.headers["x-ratata-api-key"])
            assertEquals("$session1:${RtrpConstants.ZERO_UUID}:0", req0.headers["idempotency-key"])
            assertEquals("$session2:${RtrpConstants.ZERO_UUID}:0", req1.headers["idempotency-key"])

            val decoded1 = RtrpCodec.decodeChunk(req0.body)
            assertEquals(Platform.RN_ANDROID, decoded1.header.platform)
            assertEquals(session1, decoded1.header.sessionId)
            assertTrue(decoded1.header.isFinal)
            val mobileRecords = (decoded1.payload as RtrpPayload.Mobile).records
            assertTrue(mobileRecords.any { it.payload is RecordPayload.SessionMeta })
            assertTrue(mobileRecords.any { it.payload is RecordPayload.Keyframe })
            assertTrue(mobileRecords.any { it.payload is RecordPayload.NavigationEvent })
            assertTrue(mobileRecords.any { it.payload is RecordPayload.CustomMarker })

            // Verify HTTP 400 drops poison chunk permanently
            fakeClockMs += 500L
            engine.recordCustomMarker("01941234-5678-7000-8000-000000000400", "poison_test")
            assertEquals(1, engine.flushChunks(isFinal = false))
            server.statusCode.set(400)
            val summary400 = engine.getUploader().drainPendingNow(10)
            assertEquals(1, summary400.droppedCount)
            assertEquals(0, engine.drainSpool(10).size)

            engine.stopCapture(isFinal = true)
            engine.getUploader().shutdown()
        } finally {
            server.stop()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun ratataReplayModuleImplementsAll13LockedBridgeMethodsEventsPackageAndManifestConfig() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val reactCtx = BridgeReactContext(activity.applicationContext)
        val spoolDir = File(activity.cacheDir, "ratata_bridge_${System.nanoTime()}")
        val emittedEvents = ArrayList<Pair<String, WritableMap>>()

        val engine = AndroidReplayEngine(
            context = reactCtx,
            spoolDir = spoolDir,
            mainHandler = null,
        )
        val module = RatataReplayModule(
            reactContext = reactCtx,
            engine = engine,
            writableFactory = javaOnlyFactory,
            eventSink = { name, params -> emittedEvents.add(Pair(name, params)) },
        )

        try {
            // 0. Canonical module name & synchronous isAvailable()
            assertEquals("RatataReplay", module.name)
            assertTrue(module.isAvailable())

            // 1. addListener / removeListeners
            module.addListener("onReplayChunk")
            module.addListener("onReplayStatusChange")
            module.addListener("onReplayError")

            // 2. getStatus() -> exact NativeReplayStatusSnapshot keys
            val pStatus = TestPromise()
            module.getStatus(pStatus)
            assertTrue(pStatus.settled)
            assertNull(pStatus.rejectedCode)
            val initStatus = pStatus.resolved as WritableMap
            assertTrue(initStatus.getBoolean("available"))
            assertEquals("idle", initStatus.getString("state"))
            assertFalse(initStatus.getBoolean("active"))
            assertFalse(initStatus.getBoolean("paused"))
            assertEquals("rn_android", initStatus.getString("platform"))
            assertEquals("mobile_wireframe", initStatus.getString("captureMode"))
            assertFalse(initStatus.getBoolean("circuitBreakerTripped"))

            // 3. startCapture(config)
            val startCfg = JavaOnlyMap().apply {
                putString("sessionId", "01941234-5678-7000-8000-000000000501")
                putString("windowId", RtrpConstants.ZERO_UUID)
                putString("apiKey", "rat_pk_0123456789abcdef0123456789abcdef")
                putString("host", "https://ratata.example.com")
                putDouble("initialChunkSeq", 0.0)
                putString("captureMode", "mobile_wireframe")
                putString("compression", "deflate_raw")
                putBoolean("maskAllTextInputs", true)
                putBoolean("maskAllText", false)
                putBoolean("maskAllImages", false)
                putBoolean("piiScrubber", true)
                putString("uploadMode", "js")
            }
            val pStart = TestPromise()
            module.startCapture(startCfg, pStart)
            assertEquals(true, pStart.resolved)
            assertTrue(emittedEvents.any { it.first == RatataReplayModule.EVENT_REPLAY_STATUS_CHANGE })

            // 4. setMaskRules
            val pRules = TestPromise()
            module.setMaskRules(JavaOnlyMap().apply { putBoolean("maskAllText", true) }, pRules)
            assertTrue(pRules.settled && pRules.rejectedCode == null)

            // 5. recordNavigation & 6. recordCustomMarker
            val pNav = TestPromise()
            module.recordNavigation("/home", "/splash", "replace", pNav)
            assertTrue(pNav.settled && pNav.rejectedCode == null)

            val pMarker = TestPromise()
            module.recordCustomMarker("01941234-5678-7000-8000-0000000005ff", "home_loaded", pMarker)
            assertTrue(pMarker.settled && pMarker.rejectedCode == null)

            // 7. pauseCapture & 8. resumeCapture
            val pPause = TestPromise()
            module.pauseCapture("user_requested", pPause)
            assertTrue(pPause.settled && pPause.rejectedCode == null)
            assertEquals("paused", engine.getStatus().state)

            val pResume = TestPromise()
            module.resumeCapture(pResume)
            assertTrue(pResume.settled && pResume.rejectedCode == null)
            assertEquals("active", engine.getStatus().state)

            // 9. flushChunks -> emits onReplayChunk with canonical payloadBase64 ONLY (no boxed payloadBytes)
            val pFlush = TestPromise()
            module.flushChunks(false, pFlush)
            assertEquals(1, pFlush.resolved)
            val chunkEv = emittedEvents.find { it.first == RatataReplayModule.EVENT_REPLAY_CHUNK }
            assertNotNull("onReplayChunk event must be emitted on flush", chunkEv)
            val chunkMap = chunkEv!!.second
            assertNotNull(chunkMap.getString("chunkId"))
            assertFalse("bridge must omit boxed WritableArray payloadBytes", chunkMap.hasKey("payloadBytes"))
            val b64 = chunkMap.getString("payloadBase64")
            assertNotNull(b64)
            val decodedBytes = decodeRfc4648(b64!!)
            assertEquals(chunkMap.getInt("byteLength"), decodedBytes.size)
            val decodedChunk = RtrpCodec.decodeChunk(decodedBytes)
            assertEquals("01941234-5678-7000-8000-000000000501", decodedChunk.header.sessionId)
            assertEquals(0L, decodedChunk.header.chunkSeq)

            // 10. drainSpool
            val pDrain = TestPromise()
            module.drainSpool(5, pDrain)
            val drained = pDrain.resolved as WritableArray
            assertEquals(1, drained.size())
            val firstChunkMap = drained.getMap(0)!!
            val firstChunkId = firstChunkMap.getString("chunkId")!!
            assertFalse("drainSpool must omit boxed payloadBytes", firstChunkMap.hasKey("payloadBytes"))
            assertEquals(firstChunkMap.getInt("byteLength"), decodeRfc4648(firstChunkMap.getString("payloadBase64")!!).size)

            // 11. ackSpoolChunk
            val pAck = TestPromise()
            module.ackSpoolChunk(firstChunkId, pAck)
            assertEquals(true, pAck.resolved)
            val pDrainAfter = TestPromise()
            module.drainSpool(5, pDrainAfter)
            assertEquals(0, (pDrainAfter.resolved as WritableArray).size())

            // 12. setSessionContext
            val pCtx = TestPromise()
            module.setSessionContext(
                JavaOnlyMap().apply {
                    putString("sessionId", "01941234-5678-7000-8000-000000000502")
                    putString("windowId", RtrpConstants.ZERO_UUID)
                    putDouble("initialChunkSeq", 0.0)
                },
                pCtx,
            )
            assertTrue(pCtx.settled && pCtx.rejectedCode == null)

            // 13. stopCapture
            val pStop = TestPromise()
            module.stopCapture(true, pStop)
            assertEquals(true, pStop.resolved)

            // Verify onReplayError event emission through module
            engine.getCircuitBreaker().recordFailure(RuntimeException("bridge_error_probe"))
            val errEv = emittedEvents.find { it.first == RatataReplayModule.EVENT_REPLAY_ERROR }
            assertNotNull("onReplayError event must be emitted", errEv)
            assertEquals("capture_error", errEv!!.second.getString("code"))
            assertEquals(1, errEv.second.getInt("consecutiveErrors"))

            module.removeListeners(3)

            // Verify RatataReplayPackage, RatataMaskViewManager, and RatataManifestConfig defaults
            val pkg = RatataReplayPackage()
            assertEquals(1, pkg.createViewManagers(reactCtx).size)
            assertEquals("RatataMaskView", RatataMaskViewManager().name)
            val manifestCfg = RatataManifestConfig.load(activity)
            assertTrue(manifestCfg.maskAllTextInputs)
            assertFalse(manifestCfg.replayEnabled)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun setMaskRulesWithTrailingColonPrefixesStillMasksAllRatataMaskViewsEndToEnd() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

        val bareMasked = TextView(activity).apply {
            tag = "__ratata_mask__"
            text = "CANARY_BARE_MASK"
        }
        val explicitMasked = TextView(activity).apply {
            tag = "__ratata_mask__:explicit_mask"
            text = "CANARY_EXPLICIT_MASK"
        }
        val piiWithIdMasked = TextView(activity).apply {
            setTag(R.id.ratata_mask_tag, "__ratata_mask__:pii_scrubber:myId")
            text = "CANARY_PII_MASK"
        }
        val bareUnmasked = TextView(activity).apply {
            tag = "__ratata_unmask__"
            text = "Visible Bare Unmask"
        }
        val explicitUnmasked = TextView(activity).apply {
            tag = "__ratata_unmask__:explicit:myId"
            text = "Visible Explicit Unmask"
        }

        listOf(bareMasked, explicitMasked, piiWithIdMasked, bareUnmasked, explicitUnmasked)
            .forEach { root.addView(it, LinearLayout.LayoutParams(300, 48)) }
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val reactCtx = BridgeReactContext(activity.applicationContext)
        val spoolDir = File(activity.cacheDir, "ratata_colon_prefix_${System.nanoTime()}")
        val engine = AndroidReplayEngine(
            context = reactCtx,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        val module = RatataReplayModule(
            reactContext = reactCtx,
            engine = engine,
            writableFactory = javaOnlyFactory,
            eventSink = { _, _ -> },
        )
        try {
            val pStart = TestPromise()
            module.startCapture(
                JavaOnlyMap().apply {
                    putString("sessionId", "01941234-5678-7000-8000-000000000601")
                    putBoolean("maskAllText", true)
                    putBoolean("maskAllTextInputs", false)
                    putBoolean("piiScrubber", false)
                },
                pStart,
            )
            assertEquals(true, pStart.resolved)

            // Match @ratata/react-native MobileReplayController.setMaskRules which sends trailing colons!
            val pRules = TestPromise()
            module.setMaskRules(
                JavaOnlyMap().apply {
                    putBoolean("maskAllTextInputs", false)
                    putBoolean("maskAllText", true)
                    putBoolean("maskAllImages", false)
                    putBoolean("piiScrubber", false)
                    putString("maskNativeIdPrefix", "__ratata_mask__:")
                    putString("unmaskNativeIdPrefix", "__ratata_unmask__:")
                },
                pRules,
            )
            assertTrue(pRules.settled && pRules.rejectedCode == null)

            assertTrue(engine.captureFrameNow(activity))
            assertEquals(1, engine.flushChunks(isFinal = true))

            val chunk = engine.drainSpool(5).single()
            val canaries = listOf("CANARY_BARE_MASK", "CANARY_EXPLICIT_MASK", "CANARY_PII_MASK")
            val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(chunk.payload, canaries)
            assertTrue("trailing-colon setMaskRules leaked masked views: ${privacyRes.violations}", privacyRes.ok)

            val decoded = RtrpCodec.decodeChunk(chunk.payload)
            val strings = (decoded.payload as RtrpPayload.Mobile).records
                .mapNotNull { it.payload as? RecordPayload.StringTableAppend }
                .flatMap { it.strings }
            assertTrue("bare __ratata_unmask__ must preserve visible text", strings.contains("Visible Bare Unmask"))
            assertTrue("__ratata_unmask__:explicit:myId must preserve visible text", strings.contains("Visible Explicit Unmask"))
            assertTrue("user nativeID myId should be preserved as cleanedTestId", strings.contains("myId"))
            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun nativeUploadModeReDrainsSecondFinalChunkFlushedWhileFirstIsInFlight() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val server = LocalBinaryHttpServer()
        val firstInFlight = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val twoUploaded = CountDownLatch(2)

        server.onRequestReceived = { reqIdx ->
            if (reqIdx == 0) {
                firstInFlight.countDown()
                releaseFirst.await(5, TimeUnit.SECONDS)
            }
            twoUploaded.countDown()
        }
        server.start()

        val spoolDir = File(activity.cacheDir, "ratata_redrain_${System.nanoTime()}")
        var fakeClockMs = 1766289600000L
        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            clockMs = { fakeClockMs },
            nanoClock = { 0L },
            mainHandler = null,
        )
        try {
            val sessionId = "01941234-5678-7000-8000-000000000701"
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = sessionId,
                        apiKey = "rat_pk_0123456789abcdef0123456789abcdef",
                        host = "http://127.0.0.1:${server.port}",
                        uploadMode = AndroidReplayEngine.UploadMode.NATIVE,
                    ),
                    initialActivity = activity,
                ),
            )

            // Flush chunk 0 -> begins uploading asynchronously and blocks inside server handler
            engine.recordCustomMarker("01941234-5678-7000-8000-00000000070a", "chunk_zero_marker")
            assertEquals(1, engine.flushChunks(isFinal = false))
            assertTrue("chunk 0 must reach server", firstInFlight.await(5, TimeUnit.SECONDS))

            // While chunk 0 is mid-flight, flush chunk 1 (isFinal = true)!
            fakeClockMs += 500L
            engine.recordCustomMarker("01941234-5678-7000-8000-00000000070b", "chunk_one_final_marker")
            assertEquals(1, engine.flushChunks(isFinal = true))

            // Release chunk 0 -> uploader MUST automatically re-drain and upload chunk 1 with zero extra calls!
            releaseFirst.countDown()
            assertTrue("second chunk flushed mid-flight must be uploaded automatically", twoUploaded.await(5, TimeUnit.SECONDS))

            // Wait briefly for spool ack on worker thread after HTTP 202 response finishes
            val deadline = System.currentTimeMillis() + 3_000L
            while (engine.drainSpool(10).isNotEmpty() && System.currentTimeMillis() < deadline) {
                Thread.sleep(20L)
            }
            assertEquals(2, server.requests.size)
            assertEquals(0, engine.drainSpool(10).size)

            val c0 = RtrpCodec.decodeChunk(server.requests[0].body)
            val c1 = RtrpCodec.decodeChunk(server.requests[1].body)
            assertEquals(0L, c0.header.chunkSeq)
            assertFalse(c0.header.isFinal)
            assertEquals(1L, c1.header.chunkSeq)
            assertTrue(c1.header.isFinal)

            engine.stopCapture(isFinal = false)
        } finally {
            releaseFirst.countDown()
            engine.getUploader().shutdown()
            server.stop()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun partialSetSessionContextPreservesPriorCredentialsClampsChunkSeqAndSharesFourMsBudget() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        repeat(20) { idx ->
            root.addView(TextView(activity).apply { text = "Row $idx" }, LinearLayout.LayoutParams(200, 30))
        }
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val server = LocalBinaryHttpServer()
        server.start()
        val spoolDir = File(activity.cacheDir, "ratata_partial_ctx_${System.nanoTime()}")

        // Clock advances 2.5 ms during extraction (under 4 ms) and +2 ms during diff (total 4.5 ms >= 4 ms!)
        var clockCall = 0
        val sharedBudgetClock = {
            clockCall++
            when (clockCall) {
                1 -> 0L // frameStartNs
                2 -> 2_500_000L // extractor 16-node check: 2.5 ms < 4 ms (extraction finishes!)
                3 -> 2_600_000L // extractor elapsedNs
                else -> 4_500_000L // differ 16-node check: 4.5 ms >= 4 ms -> MUST abort on shared budget!
            }
        }

        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = sharedBudgetClock,
            mainHandler = null,
        )
        try {
            val host = "http://127.0.0.1:${server.port}"
            assertTrue(
                engine.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-000000000801",
                        host = host,
                        apiKey = "rat_pk_initial",
                        initialChunkSeq = -10L,
                        maxWalkBudgetMs = 4L,
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = activity,
                ),
            )

            // 1. Shared 4 ms budget: extraction (2.5ms) + diff (+2ms) = 4.5ms >= 4ms -> aborts & records FRAMES_DROPPED
            assertFalse("combined walk+diff >= 4ms must abort cleanly", engine.captureFrameNow(activity))
            assertEquals(1, engine.getStatus().framesDropped)

            // 2. Partial setSessionContext updating ONLY apiKey preserves prior host, and clamps initialChunkSeq!
            engine.setSessionContext(
                AndroidReplayEngine.SessionContextUpdate(
                    sessionId = "01941234-5678-7000-8000-000000000802",
                    windowId = RtrpConstants.ZERO_UUID,
                    apiKey = "rat_pk_rotated",
                    host = null,
                    initialChunkSeq = 0x1_0000_0005L,
                ),
            )
            // Prior session flushed with clamped chunkSeq = 0
            val firstBatch = engine.drainSpool(10)
            assertEquals(1, firstBatch.size)
            assertEquals(0L, firstBatch[0].chunkSeq)
            val firstDecoded = RtrpCodec.decodeChunk(firstBatch[0].payload)
            val firstRecords = (firstDecoded.payload as RtrpPayload.Mobile).records
            assertTrue(
                "shared budget abort must emit LifecycleEvent(FRAMES_DROPPED)",
                firstRecords.any { (it.payload as? RecordPayload.LifecycleEvent)?.state == LifecycleState.FRAMES_DROPPED },
            )

            // Flush a record on session 2 -> chunkSeq must be clamped to U32_MAX, and uploader uses rotated apiKey + preserved host!
            engine.recordCustomMarker("01941234-5678-7000-8000-0000000008ff", "rotated_key_marker")
            assertEquals(1, engine.flushChunks(isFinal = true))
            val summary = engine.getUploader().drainPendingNow(10)
            assertEquals(2, summary.uploadedCount)
            assertEquals(2, server.requests.size)
            assertEquals("rat_pk_rotated", server.requests[1].headers["x-ratata-api-key"])
            val secondDecoded = RtrpCodec.decodeChunk(server.requests[1].body)
            assertEquals(RtrpVarint.U32_MAX, secondDecoded.header.chunkSeq)

            engine.stopCapture(isFinal = false)
        } finally {
            engine.getUploader().shutdown()
            server.stop()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun overflowInitialChunkSeqWrapsCleanlyAcrossThreeConsecutiveFlushesWithoutTrippingCircuitBreaker() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val reactCtx = BridgeReactContext(activity.applicationContext)
        val spoolDir = File(activity.cacheDir, "ratata_u32_rollover_${System.nanoTime()}")
        val emittedChunks = ArrayList<WritableMap>()

        val engine = AndroidReplayEngine(
            context = reactCtx,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = null,
        )
        val module = RatataReplayModule(
            reactContext = reactCtx,
            engine = engine,
            writableFactory = javaOnlyFactory,
            eventSink = { name, params ->
                if (name == RatataReplayModule.EVENT_REPLAY_CHUNK) {
                    emittedChunks.add(params)
                }
            },
        )
        try {
            val pStart = TestPromise()
            module.startCapture(
                JavaOnlyMap().apply {
                    putString("sessionId", "01941234-5678-7000-8000-000000000901")
                    putString("windowId", RtrpConstants.ZERO_UUID)
                    putDouble("initialChunkSeq", 5_000_000_000.0)
                    putString("uploadMode", "js")
                },
                pStart,
            )
            assertEquals(true, pStart.resolved)

            val expectedSeqs = listOf(RtrpVarint.U32_MAX, 0L, 1L)
            for ((idx, expectedSeq) in expectedSeqs.withIndex()) {
                val pMarker = TestPromise()
                module.recordCustomMarker(
                    "01941234-5678-7000-8000-00000000090${idx + 2}",
                    "rollover_marker_$idx",
                    pMarker,
                )
                assertTrue(pMarker.settled && pMarker.rejectedCode == null)

                val pFlush = TestPromise()
                module.flushChunks(false, pFlush)
                assertEquals("flush #$idx must succeed across u32 rollover", 1, pFlush.resolved)

                val decoded = RtrpCodec.decodeChunk(
                    decodeRfc4648(emittedChunks[idx].getString("payloadBase64")!!),
                )
                assertEquals(expectedSeq, decoded.header.chunkSeq)
            }

            val pStatus = TestPromise()
            module.getStatus(pStatus)
            val status = pStatus.resolved as WritableMap
            assertEquals("active", status.getString("state"))
            assertEquals(0, status.getInt("consecutiveErrors"))
            assertFalse(status.getBoolean("circuitBreakerTripped"))

            val spooled = engine.drainSpool(10)
            assertEquals(3, spooled.size)
            assertEquals(expectedSeqs, spooled.map { it.chunkSeq })

            val pStop = TestPromise()
            module.stopCapture(true, pStop)
            assertEquals(true, pStop.resolved)
        } finally {
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun concurrentStopStartAndPauseResumeDuringDequeuedTickDoNotSpawnDuplicateTickerChains() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(activity).apply { text = "Ticker Generation Guard" })
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        val spoolDir = File(activity.cacheDir, "ratata_ticker_gen_${System.nanoTime()}")
        val throttleMs = 120L
        val config = AndroidReplayEngine.StartCaptureConfig(
            sessionId = "01941234-5678-7000-8000-000000000950",
            throttleMs = throttleMs,
            flushIntervalMs = 60_000L,
            uploadMode = AndroidReplayEngine.UploadMode.JS,
        )

        val dispatchedTickCount = AtomicInteger(0)
        val rootCaptureCount = AtomicInteger(0)
        val pendingRaceAction = AtomicReference<(() -> Unit)?>(null)
        val workerError = AtomicReference<Throwable?>(null)

        val interceptingHandler = object : Handler(Looper.getMainLooper()) {
            override fun dispatchMessage(msg: Message) {
                val raceAction = pendingRaceAction.getAndSet(null)
                if (raceAction != null) {
                    // Message is ALREADY dequeued by Looper right before Runnable.run() enters synchronized(lock).
                    // Execute concurrent lifecycle transition on a worker thread, then release the stale tick!
                    val done = CountDownLatch(1)
                    Thread {
                        try {
                            raceAction()
                        } catch (t: Throwable) {
                            workerError.set(t)
                        } finally {
                            done.countDown()
                        }
                    }.start()
                    assertTrue("concurrent worker transition timed out", done.await(5, TimeUnit.SECONDS))
                    workerError.get()?.let { throw AssertionError("concurrent worker threw", it) }
                    super.dispatchMessage(msg)
                    return
                }
                dispatchedTickCount.incrementAndGet()
                super.dispatchMessage(msg)
            }
        }

        val engine = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDir,
            nanoClock = { 0L },
            mainHandler = interceptingHandler,
            viewInspectorHook = { view ->
                if (view === root) {
                    rootCaptureCount.incrementAndGet()
                }
            },
        )
        val mainShadowLooper = Shadows.shadowOf(Looper.getMainLooper())

        try {
            assertTrue(engine.startCapture(config, initialActivity = activity))

            // Phase 1: Concurrent stopCapture(false) + startCapture(config, activity) while Tick #1 is dequeued
            pendingRaceAction.set {
                assertTrue(engine.stopCapture(isFinal = false))
                assertTrue(engine.startCapture(config, initialActivity = activity))
            }
            mainShadowLooper.idleFor(throttleMs, TimeUnit.MILLISECONDS)

            // Stale tick must NOT have captured a frame, consumed dirty, or scheduled a parallel chain
            assertEquals("stale tick after stop+start must not execute capture", 0, rootCaptureCount.get())
            assertEquals("stale tick must not increment post-race dispatch counter", 0, dispatchedTickCount.get())
            assertTrue("stale tick must not consume dirty flag", engine.getLifecycleTracker().dirty.get())

            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                mainShadowLooper.idleFor(throttleMs, TimeUnit.MILLISECONDS)
            }
            assertEquals(
                "stop+start race must fire exactly 3 ticks across 3 x throttleMs (never duplicate chain)",
                3,
                dispatchedTickCount.get(),
            )
            assertEquals(
                "stop+start race must capture exactly 3 frames across 3 x throttleMs",
                3,
                rootCaptureCount.get(),
            )

            // Phase 2: Concurrent pauseCapture + resumeCapture while next tick is dequeued
            dispatchedTickCount.set(0)
            rootCaptureCount.set(0)
            pendingRaceAction.set {
                engine.pauseCapture("race_pause")
                engine.resumeCapture()
            }
            engine.getLifecycleTracker().dirty.set(true)
            mainShadowLooper.idleFor(throttleMs, TimeUnit.MILLISECONDS)

            assertEquals("active", engine.getStatus().state)
            assertEquals("stale tick after pause+resume must not execute capture", 0, rootCaptureCount.get())
            assertEquals("stale tick must not increment post-race dispatch counter", 0, dispatchedTickCount.get())
            assertTrue("stale tick must not consume dirty flag", engine.getLifecycleTracker().dirty.get())

            repeat(3) {
                engine.getLifecycleTracker().dirty.set(true)
                mainShadowLooper.idleFor(throttleMs, TimeUnit.MILLISECONDS)
            }
            assertEquals(
                "pause+resume race must fire exactly 3 ticks across 3 x throttleMs (never duplicate chain)",
                3,
                dispatchedTickCount.get(),
            )
            assertEquals(
                "pause+resume race must capture exactly 3 frames across 3 x throttleMs",
                3,
                rootCaptureCount.get(),
            )

            assertTrue(engine.stopCapture(isFinal = false))
        } finally {
            engine.stopCapture(isFinal = false)
            engine.getUploader().shutdown()
            spoolDir.deleteRecursively()
        }
    }

    @Test
    fun stopCapturePreservesCircuitBreakerErrorStateWhenAlreadyOpenAndOnReentrantFifthErrorTrip() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        activity.setContentView(LinearLayout(activity))

        // Path A: Circuit breaker is ALREADY open before stopCapture(isFinal = true)
        val spoolDirA = File(activity.cacheDir, "ratata_stop_cb_a_${System.nanoTime()}")
        val statusesA = ArrayList<AndroidReplayEngine.StatusSnapshot>()
        val chunksA = ArrayList<com.ratata.replay.core.AtomicDiskSpool.SpooledChunk>()
        val engineA = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDirA,
            nanoClock = { 0L },
            mainHandler = null,
        )
        engineA.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) {
                    chunksA.add(chunk)
                }
                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    statusesA.add(status)
                }
                override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) = Unit
            },
        )
        try {
            assertTrue(
                engineA.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-0000000009a1",
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = activity,
                ),
            )
            engineA.recordCustomMarker("01941234-5678-7000-8000-0000000009aa", "buffered_before_trip")
            assertTrue(engineA.getStatus().bufferedRecords > 0)

            // Trip circuit breaker open with 5 consecutive failures
            repeat(5) { idx ->
                engineA.getCircuitBreaker().recordFailure(RuntimeException("already_open_$idx"))
            }
            assertTrue(engineA.getCircuitBreaker().isOpen)
            assertEquals("error", engineA.getStatus().state)
            assertEquals("circuit_breaker_tripped", engineA.getStatus().reason)
            val statusCountBeforeStop = statusesA.size

            // Calling stopCapture(isFinal = true) MUST NOT flush or clobber reason to "stopped"
            assertTrue(engineA.stopCapture(isFinal = true))
            val statusAfterStopA = engineA.getStatus()
            assertEquals("error", statusAfterStopA.state)
            assertEquals("circuit_breaker_tripped", statusAfterStopA.reason)
            assertTrue(statusAfterStopA.circuitBreakerTripped)
            assertFalse(statusAfterStopA.active)
            assertEquals("stopCapture on open breaker must not flush chunks", 0, chunksA.size)
            assertEquals("stopCapture on open breaker must not spool chunks", 0, engineA.drainSpool(10).size)
            assertEquals(
                "stopCapture on open breaker must not emit a clobbered status change",
                statusCountBeforeStop,
                statusesA.size,
            )
            assertEquals("circuit_breaker_tripped", statusesA.last().reason)
        } finally {
            engineA.getUploader().shutdown()
            spoolDirA.deleteRecursively()
        }

        // Path B: Re-entrant 5th-error circuit-breaker trip inside stopCapture(isFinal = true)'s flushChunksLocked
        val spoolDirB = File(activity.cacheDir, "ratata_stop_cb_b_${System.nanoTime()}")
        val statusesB = ArrayList<AndroidReplayEngine.StatusSnapshot>()
        val chunksB = ArrayList<com.ratata.replay.core.AtomicDiskSpool.SpooledChunk>()
        val throwOnClock = AtomicBoolean(false)
        var fakeNowMs = 1766289600000L
        val engineB = AndroidReplayEngine(
            context = activity,
            spoolDir = spoolDirB,
            clockMs = {
                if (throwOnClock.get()) {
                    throw IllegalStateException("reentrant_5th_error_during_stop_flush")
                }
                fakeNowMs
            },
            nanoClock = { 0L },
            mainHandler = null,
        )
        engineB.setListener(
            object : AndroidReplayEngine.Listener {
                override fun onReplayChunk(chunk: com.ratata.replay.core.AtomicDiskSpool.SpooledChunk) {
                    chunksB.add(chunk)
                }
                override fun onReplayStatusChange(status: AndroidReplayEngine.StatusSnapshot) {
                    statusesB.add(status)
                }
                override fun onReplayError(code: String, message: String, fatal: Boolean, consecutiveErrors: Int) = Unit
            },
        )
        try {
            assertTrue(
                engineB.startCapture(
                    AndroidReplayEngine.StartCaptureConfig(
                        sessionId = "01941234-5678-7000-8000-0000000009b1",
                        uploadMode = AndroidReplayEngine.UploadMode.JS,
                    ),
                    initialActivity = activity,
                ),
            )
            engineB.recordCustomMarker("01941234-5678-7000-8000-0000000009bb", "buffered_for_reentrant_trip")

            // Prime circuit breaker with 4 failures (one short of tripping)
            repeat(4) { idx ->
                engineB.getCircuitBreaker().recordFailure(RuntimeException("prior_err_$idx"))
            }
            assertFalse(engineB.getCircuitBreaker().isOpen)
            assertEquals(4, engineB.getCircuitBreaker().failureCount)

            // Trigger 5th failure INSIDE stopCapture()'s flushChunksLocked()!
            throwOnClock.set(true)
            assertTrue(engineB.stopCapture(isFinal = true))
            throwOnClock.set(false)

            assertTrue("5th error during stopCapture flush must trip circuit breaker", engineB.getCircuitBreaker().isOpen)
            val statusAfterStopB = engineB.getStatus()
            assertEquals("re-entrant trip inside stopCapture must keep state='error'", "error", statusAfterStopB.state)
            assertEquals(
                "re-entrant trip inside stopCapture must preserve reason='circuit_breaker_tripped'",
                "circuit_breaker_tripped",
                statusAfterStopB.reason,
            )
            assertTrue(statusAfterStopB.circuitBreakerTripped)
            assertEquals(0, chunksB.size)
            assertEquals("last emitted status must be error/circuit_breaker_tripped", "error", statusesB.last().state)
            assertEquals("circuit_breaker_tripped", statusesB.last().reason)
            assertFalse("must never emit a clobbered stopped status after breaker trip", statusesB.any { it.reason == "stopped" })
        } finally {
            throwOnClock.set(false)
            engineB.getUploader().shutdown()
            spoolDirB.deleteRecursively()
        }
    }

    @Test
    fun httpUploaderAsyncDrains20ChunkOfflineBacklogAnd20ChunkMidFlightBurstInFifoAndStopsCleanlyOnDeferral() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val apiKey = "rat_pk_0123456789abcdef0123456789abcdef"

        // Part 1: 20-chunk offline backlog ending with is_final = true + single default triggerUploadAsync() (maxChunks = 16)
        run {
            val server = LocalBinaryHttpServer()
            val all20Uploaded = CountDownLatch(20)
            server.onRequestReceived = { all20Uploaded.countDown() }
            server.start()

            val spoolDir = File(activity.cacheDir, "ratata_w9_fix6_backlog_${System.nanoTime()}")
            var fakeClockMs = 1766289600000L
            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )
            try {
                val sessionId = "01941234-5678-7000-8000-000000001980"
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = sessionId,
                            apiKey = apiKey,
                            host = "http://127.0.0.1:${server.port}",
                            uploadMode = AndroidReplayEngine.UploadMode.JS, // buffer in spool offline first
                        ),
                        initialActivity = activity,
                    ),
                )
                for (i in 0 until 20) {
                    fakeClockMs += 100L
                    val hexIdx = i.toString(16).padStart(2, '0')
                    engine.recordCustomMarker("01941234-5678-7000-8000-000000001a$hexIdx", "offline_marker_$i")
                    assertEquals(1, engine.flushChunks(isFinal = (i == 19)))
                }
                assertEquals("20 offline chunks must be spooled", 20, engine.drainSpool(32).size)

                // Single default triggerUploadAsync() (maxChunks = 16) MUST drain all 20/20 including is_final = true!
                engine.getUploader().triggerUploadAsync()
                assertTrue("all 20 offline backlog chunks must upload", all20Uploaded.await(10, TimeUnit.SECONDS))

                val deadline = System.currentTimeMillis() + 3_000L
                while (engine.drainSpool(32).isNotEmpty() && System.currentTimeMillis() < deadline) {
                    Thread.sleep(20L)
                }
                assertEquals("0 chunks must remain stranded in spool", 0, engine.drainSpool(32).size)
                assertEquals(20, server.requests.size)

                for (i in 0 until 20) {
                    val req = server.requests[i]
                    assertEquals("$sessionId:${RtrpConstants.ZERO_UUID}:$i", req.headers["idempotency-key"])
                    val decoded = RtrpCodec.decodeChunk(req.body)
                    assertEquals("strict FIFO chunkSeq mismatch at $i", i.toLong(), decoded.header.chunkSeq)
                    assertEquals(i == 19, decoded.header.isFinal)
                }
                engine.stopCapture(isFinal = false)
            } finally {
                engine.getUploader().shutdown()
                server.stop()
                spoolDir.deleteRecursively()
            }
        }

        // Part 2: 20-chunk concurrent mid-flight burst while chunk 0 is in-flight + default triggerUploadAsync()
        run {
            val server = LocalBinaryHttpServer()
            val firstInFlight = CountDownLatch(1)
            val releaseFirst = CountDownLatch(1)
            val all20Uploaded = CountDownLatch(20)
            server.onRequestReceived = { reqIdx ->
                if (reqIdx == 0) {
                    firstInFlight.countDown()
                    releaseFirst.await(5, TimeUnit.SECONDS)
                }
                all20Uploaded.countDown()
            }
            server.start()

            val spoolDir = File(activity.cacheDir, "ratata_w9_fix6_burst_${System.nanoTime()}")
            var fakeClockMs = 1766289600000L
            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )
            try {
                val sessionId = "01941234-5678-7000-8000-000000001981"
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = sessionId,
                            apiKey = apiKey,
                            host = "http://127.0.0.1:${server.port}",
                            uploadMode = AndroidReplayEngine.UploadMode.NATIVE,
                        ),
                        initialActivity = activity,
                    ),
                )

                // Chunk 0 starts uploading and blocks mid-flight inside server
                engine.recordCustomMarker("01941234-5678-7000-8000-000000001b00", "burst_marker_0")
                assertEquals(1, engine.flushChunks(isFinal = false))
                assertTrue("chunk 0 must reach server", firstInFlight.await(5, TimeUnit.SECONDS))

                // While chunk 0 is mid-flight, burst-flush chunks 1..19 (each triggers default triggerUploadAsync())
                for (i in 1 until 20) {
                    fakeClockMs += 100L
                    val hexIdx = i.toString(16).padStart(2, '0')
                    engine.recordCustomMarker("01941234-5678-7000-8000-000000001b$hexIdx", "burst_marker_$i")
                    assertEquals(1, engine.flushChunks(isFinal = (i == 19)))
                }

                // Release chunk 0 -> uploader MUST drain all 20/20 in strict FIFO order with 0 stranded!
                releaseFirst.countDown()
                assertTrue("all 20 mid-flight burst chunks must upload", all20Uploaded.await(10, TimeUnit.SECONDS))

                val deadline = System.currentTimeMillis() + 3_000L
                while (engine.drainSpool(32).isNotEmpty() && System.currentTimeMillis() < deadline) {
                    Thread.sleep(20L)
                }
                assertEquals("0 burst chunks may remain stranded in spool", 0, engine.drainSpool(32).size)
                assertEquals(20, server.requests.size)

                for (i in 0 until 20) {
                    val decoded = RtrpCodec.decodeChunk(server.requests[i].body)
                    assertEquals("strict FIFO burst chunkSeq mismatch at $i", i.toLong(), decoded.header.chunkSeq)
                    assertEquals(i == 19, decoded.header.isFinal)
                }
                engine.stopCapture(isFinal = false)
            } finally {
                releaseFirst.countDown()
                engine.getUploader().shutdown()
                server.stop()
                spoolDir.deleteRecursively()
            }
        }

        // Part 3: HTTP 503 and 429 deferrals stop the async batch loop immediately without spinning
        for ((status, retryAfterHeader) in listOf(503 to null, 429 to "30")) {
            val server = LocalBinaryHttpServer()
            val firstAttempt = CountDownLatch(1)
            server.statusCode.set(status)
            server.retryAfter = retryAfterHeader
            server.onRequestReceived = { firstAttempt.countDown() }
            server.start()

            val spoolDir = File(activity.cacheDir, "ratata_w9_fix6_defer_${status}_${System.nanoTime()}")
            var fakeClockMs = 1766289600000L
            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001982",
                            apiKey = apiKey,
                            host = "http://127.0.0.1:${server.port}",
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = activity,
                    ),
                )
                for (i in 0 until 20) {
                    fakeClockMs += 100L
                    val hexIdx = i.toString(16).padStart(2, '0')
                    engine.recordCustomMarker("01941234-5678-7000-8000-000000001c$hexIdx", "defer_marker_$i")
                    assertEquals(1, engine.flushChunks(isFinal = (i == 19)))
                }

                engine.getUploader().triggerUploadAsync()
                assertTrue("HTTP $status probe must attempt first chunk", firstAttempt.await(5, TimeUnit.SECONDS))
                Thread.sleep(250L)

                assertEquals("HTTP $status deferral must stop batch loop after 1 attempt without spinning", 1, server.requests.size)
                assertEquals("all 20 deferred chunks must stay in spool", 20, engine.drainSpool(32).size)
                assertTrue("HTTP $status must advance backoffUntilMs", engine.getUploader().backoffUntilMs > fakeClockMs)
                engine.stopCapture(isFinal = false)
            } finally {
                engine.getUploader().shutdown()
                server.stop()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun hostileMaxWalkBudgetMsAndThrottleMsOverflowClampedSafelyAcrossKotlinAndRnBridge() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        // Populate >= 20 views so the 16-node walk-budget check executes during extraction and diffing
        repeat(24) { idx ->
            root.addView(TextView(activity).apply { text = "Hostile Budget Row $idx" }, LinearLayout.LayoutParams(240, 28))
        }
        activity.setContentView(root)
        activity.window.decorView.measure(
            View.MeasureSpec.makeMeasureSpec(360, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY),
        )
        activity.window.decorView.layout(0, 0, 360, 800)

        // Part A: Direct Kotlin StartCaptureConfig with Long.MAX_VALUE / Int.MAX_VALUE and extreme negative values
        run {
            val spoolDir = File(activity.cacheDir, "ratata_w11_hostile_kotlin_${System.nanoTime()}")
            val engine = AndroidReplayEngine(
                context = activity,
                spoolDir = spoolDir,
                nanoClock = { 1_000L }, // 0 ms elapsed
                mainHandler = null,
            )
            try {
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e01",
                            maxWalkBudgetMs = Long.MAX_VALUE,
                            throttleMs = Long.MAX_VALUE,
                            maxNodesPerFrame = Int.MAX_VALUE,
                            maxTreeDepth = Int.MAX_VALUE,
                            maxSpoolBytes = Int.MAX_VALUE,
                            flushIntervalMs = Long.MAX_VALUE,
                            initialChunkSeq = Long.MAX_VALUE,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = activity,
                    ),
                )

                assertTrue(
                    "maxWalkBudgetMs = Long.MAX_VALUE must clamp before ns multiplication and capture cleanly at 0ms elapsed",
                    engine.captureFrameNow(activity),
                )
                assertEquals("0 frames may be dropped on hostile Long.MAX_VALUE budget", 0, engine.getStatus().framesDropped)

                val normalDecision = engine.getThrottleController().currentDecision()
                assertEquals("throttleMs = Long.MAX_VALUE must clamp to 10_000ms", 10_000L, normalDecision.captureIntervalMs)
                val throttledDecision = engine.getThrottleController().onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_MODERATE)
                assertTrue(
                    "throttledIntervalMs must remain positive without signed Long overflow, got ${throttledDecision.captureIntervalMs}",
                    throttledDecision.captureIntervalMs >= DeviceThrottleController.DEFAULT_THROTTLED_INTERVAL_MS,
                )
                assertTrue("maxSpoolBytes = Int.MAX_VALUE must be capped safely (<= 16 MiB)", engine.getSpool().maxBytes <= 16 * 1024 * 1024)

                assertEquals(1, engine.flushChunks(isFinal = false))
                assertTrue("drainSpool(0) must return empty list", engine.drainSpool(0).isEmpty())
                assertTrue("drainSpool(-5) must return empty list", engine.drainSpool(-5).isEmpty())
                val drained = engine.drainSpool(Int.MAX_VALUE)
                assertEquals("drainSpool(Int.MAX_VALUE) must return spooled chunk without OOM", 1, drained.size)
                val decoded = RtrpCodec.decodeChunk(drained[0].payload)
                assertEquals(RtrpVarint.U32_MAX, decoded.header.chunkSeq)
                val records = (decoded.payload as RtrpPayload.Mobile).records
                assertTrue("chunk must contain Keyframe", records.any { it.payload is RecordPayload.Keyframe })

                // Also verify extreme negative values clamp cleanly without crashing or dropping frames
                assertTrue(
                    engine.startCapture(
                        AndroidReplayEngine.StartCaptureConfig(
                            sessionId = "01941234-5678-7000-8000-000000001e02",
                            maxWalkBudgetMs = Long.MIN_VALUE,
                            throttleMs = Long.MIN_VALUE,
                            maxNodesPerFrame = Int.MIN_VALUE,
                            maxTreeDepth = Int.MIN_VALUE,
                            maxSpoolBytes = Int.MIN_VALUE,
                            flushIntervalMs = Long.MIN_VALUE,
                            initialChunkSeq = Long.MIN_VALUE,
                            uploadMode = AndroidReplayEngine.UploadMode.JS,
                        ),
                        initialActivity = activity,
                    ),
                )
                assertTrue("extreme negative config must clamp safely and still capture at 0ms elapsed", engine.captureFrameNow(activity))
                assertEquals(0, engine.getStatus().framesDropped)
                assertEquals(50L, engine.getThrottleController().currentDecision().captureIntervalMs)
                engine.stopCapture(isFinal = false)
            } finally {
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }

        // Part B: Through RatataReplayModule.startCapture(JavaOnlyMap) with JS Infinity / -Infinity / NaN
        run {
            val reactCtx = BridgeReactContext(activity.applicationContext)
            val spoolDir = File(activity.cacheDir, "ratata_w11_hostile_rn_${System.nanoTime()}")
            val engine = AndroidReplayEngine(
                context = reactCtx,
                spoolDir = spoolDir,
                nanoClock = { 1_000L }, // 0 ms elapsed
                mainHandler = null,
            )
            val module = RatataReplayModule(
                reactContext = reactCtx,
                engine = engine,
                writableFactory = javaOnlyFactory,
                eventSink = { _, _ -> },
            )
            try {
                val infCfg = JavaOnlyMap().apply {
                    putString("sessionId", "01941234-5678-7000-8000-000000001e03")
                    putString("windowId", RtrpConstants.ZERO_UUID)
                    putDouble("maxWalkBudgetMs", Double.POSITIVE_INFINITY)
                    putDouble("throttleMs", Double.POSITIVE_INFINITY)
                    putDouble("maxNodesPerFrame", Double.POSITIVE_INFINITY)
                    putDouble("maxTreeDepth", Double.POSITIVE_INFINITY)
                    putDouble("maxSpoolBytes", Double.POSITIVE_INFINITY)
                    putDouble("flushIntervalMs", Double.POSITIVE_INFINITY)
                    putDouble("initialChunkSeq", Double.POSITIVE_INFINITY)
                    putString("uploadMode", "js")
                }
                val pInf = TestPromise()
                module.startCapture(infCfg, pInf)
                assertNull("startCapture with Infinity config must not reject", pInf.rejectedCode)
                assertEquals(true, pInf.resolved)

                assertTrue(
                    "RN bridge maxWalkBudgetMs = Double.POSITIVE_INFINITY must not overflow to negative ns",
                    engine.captureFrameNow(activity),
                )
                assertEquals(0, engine.getStatus().framesDropped)
                assertEquals(10_000L, engine.getThrottleController().currentDecision().captureIntervalMs)
                assertTrue(engine.getSpool().maxBytes <= 16 * 1024 * 1024)

                assertEquals(1, engine.flushChunks(isFinal = false))
                val infChunk = engine.drainSpool(10).single()
                val infDecoded = RtrpCodec.decodeChunk(infChunk.payload)
                val infRecords = (infDecoded.payload as RtrpPayload.Mobile).records
                assertTrue("RN bridge Infinity session must emit Keyframe", infRecords.any { it.payload is RecordPayload.Keyframe })
                engine.ackSpoolChunk(infChunk.chunkId)

                // Also verify NaN & -Infinity through RN bridge never crash or drop frames
                for ((idx, hostileDouble) in listOf(Double.NaN, Double.NEGATIVE_INFINITY).withIndex()) {
                    val map = JavaOnlyMap().apply {
                        putString("sessionId", "01941234-5678-7000-8000-000000001e0${4 + idx}")
                        putDouble("maxWalkBudgetMs", hostileDouble)
                        putDouble("throttleMs", hostileDouble)
                        putDouble("maxNodesPerFrame", hostileDouble)
                        putDouble("maxTreeDepth", hostileDouble)
                        putDouble("maxSpoolBytes", hostileDouble)
                        putDouble("flushIntervalMs", hostileDouble)
                        putDouble("initialChunkSeq", hostileDouble)
                        putString("uploadMode", "js")
                    }
                    val p = TestPromise()
                    module.startCapture(map, p)
                    assertNull("startCapture with $hostileDouble must not reject", p.rejectedCode)
                    assertEquals(true, p.resolved)
                    assertTrue("RN bridge $hostileDouble must capture cleanly at 0ms elapsed", engine.captureFrameNow(activity))
                    assertEquals(0, engine.getStatus().framesDropped)
                }

                engine.stopCapture(isFinal = false)
            } finally {
                engine.getUploader().shutdown()
                spoolDir.deleteRecursively()
            }
        }
    }

    @Test
    fun uploadModeNativeAndJsEnforceExclusiveOrBetweenNativeHttpUploadAndOnReplayChunk() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val reactCtx = BridgeReactContext(activity.applicationContext)
        val apiKey = "rat_pk_0123456789abcdef0123456789abcdef"

        // Mode A: uploadMode = "native" -> triggers native RtrpHttpUploader ONLY and emits ZERO onReplayChunk events!
        run {
            val server = LocalBinaryHttpServer()
            val twoUploaded = CountDownLatch(2)
            server.onRequestReceived = { twoUploaded.countDown() }
            server.start()

            val spoolDir = File(activity.cacheDir, "ratata_xor_native_${System.nanoTime()}")
            val emittedChunkEvents = CopyOnWriteArrayList<WritableMap>()
            var fakeClockMs = 1766289600000L
            val engine = AndroidReplayEngine(
                context = reactCtx,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )
            val module = RatataReplayModule(
                reactContext = reactCtx,
                engine = engine,
                writableFactory = javaOnlyFactory,
                eventSink = { name, params ->
                    if (name == RatataReplayModule.EVENT_REPLAY_CHUNK) {
                        emittedChunkEvents.add(params)
                    }
                },
            )
            try {
                val sessionId = "01941234-5678-7000-8000-000000001f01"
                val pStart = TestPromise()
                module.startCapture(
                    JavaOnlyMap().apply {
                        putString("sessionId", sessionId)
                        putString("windowId", RtrpConstants.ZERO_UUID)
                        putString("apiKey", apiKey)
                        putString("host", "http://127.0.0.1:${server.port}")
                        putString("uploadMode", "native")
                    },
                    pStart,
                )
                assertEquals(true, pStart.resolved)

                val pMarker0 = TestPromise()
                module.recordCustomMarker("01941234-5678-7000-8000-000000001f0a", "native_mode_chunk_0", pMarker0)
                assertNull(pMarker0.rejectedCode)
                val pFlush0 = TestPromise()
                module.flushChunks(false, pFlush0)
                assertEquals(1, pFlush0.resolved)

                fakeClockMs += 500L
                val pMarker1 = TestPromise()
                module.recordCustomMarker("01941234-5678-7000-8000-000000001f0b", "native_mode_chunk_1", pMarker1)
                assertNull(pMarker1.rejectedCode)
                val pStop = TestPromise()
                module.stopCapture(true, pStop)
                assertEquals(true, pStop.resolved)

                assertTrue("native mode must upload both flushed chunks via RtrpHttpUploader", twoUploaded.await(5, TimeUnit.SECONDS))
                val deadline = System.currentTimeMillis() + 3_000L
                while (engine.drainSpool(10).isNotEmpty() && System.currentTimeMillis() < deadline) {
                    Thread.sleep(20L)
                }

                assertEquals("uploadMode='native' MUST emit 0 onReplayChunk events", 0, emittedChunkEvents.size)
                assertEquals("uploadMode='native' must upload exactly 2 raw binary HTTP requests", 2, server.requests.size)
                assertEquals("spool must be fully acked by native uploader", 0, engine.drainSpool(10).size)

                val req0 = server.requests[0]
                val req1 = server.requests[1]
                assertEquals(RtrpHttpUploader.CONTENT_TYPE_RTRP, req0.headers["content-type"])
                assertEquals(apiKey, req0.headers["x-ratata-api-key"])
                assertEquals("$sessionId:${RtrpConstants.ZERO_UUID}:0", req0.headers["idempotency-key"])
                assertEquals("$sessionId:${RtrpConstants.ZERO_UUID}:1", req1.headers["idempotency-key"])

                val dec0 = RtrpCodec.decodeChunk(req0.body)
                val dec1 = RtrpCodec.decodeChunk(req1.body)
                assertEquals(0L, dec0.header.chunkSeq)
                assertFalse(dec0.header.isFinal)
                assertEquals(1L, dec1.header.chunkSeq)
                assertTrue(dec1.header.isFinal)
            } finally {
                engine.getUploader().shutdown()
                server.stop()
                spoolDir.deleteRecursively()
            }
        }

        // Mode B: uploadMode = "js" -> emits onReplayChunk ONLY and triggers ZERO native HTTP uploads!
        run {
            val server = LocalBinaryHttpServer()
            server.start()

            val spoolDir = File(activity.cacheDir, "ratata_xor_js_${System.nanoTime()}")
            val emittedChunkEvents = CopyOnWriteArrayList<WritableMap>()
            var fakeClockMs = 1766289600000L
            val engine = AndroidReplayEngine(
                context = reactCtx,
                spoolDir = spoolDir,
                clockMs = { fakeClockMs },
                nanoClock = { 0L },
                mainHandler = null,
            )
            val module = RatataReplayModule(
                reactContext = reactCtx,
                engine = engine,
                writableFactory = javaOnlyFactory,
                eventSink = { name, params ->
                    if (name == RatataReplayModule.EVENT_REPLAY_CHUNK) {
                        emittedChunkEvents.add(params)
                    }
                },
            )
            try {
                val sessionId = "01941234-5678-7000-8000-000000001f02"
                val pStart = TestPromise()
                module.startCapture(
                    JavaOnlyMap().apply {
                        putString("sessionId", sessionId)
                        putString("windowId", RtrpConstants.ZERO_UUID)
                        putString("apiKey", apiKey)
                        putString("host", "http://127.0.0.1:${server.port}")
                        putString("uploadMode", "js")
                    },
                    pStart,
                )
                assertEquals(true, pStart.resolved)

                val pMarker0 = TestPromise()
                module.recordCustomMarker("01941234-5678-7000-8000-000000001f1a", "js_mode_chunk_0", pMarker0)
                assertNull(pMarker0.rejectedCode)
                val pFlush0 = TestPromise()
                module.flushChunks(false, pFlush0)
                assertEquals(1, pFlush0.resolved)

                fakeClockMs += 500L
                val pMarker1 = TestPromise()
                module.recordCustomMarker("01941234-5678-7000-8000-000000001f1b", "js_mode_chunk_1", pMarker1)
                assertNull(pMarker1.rejectedCode)
                val pStop = TestPromise()
                module.stopCapture(true, pStop)
                assertEquals(true, pStop.resolved)

                // Wait briefly to prove no background native uploader thread fires HTTP requests in JS mode
                Thread.sleep(200L)

                assertEquals("uploadMode='js' must emit exactly 2 onReplayChunk events", 2, emittedChunkEvents.size)
                assertEquals("uploadMode='js' MUST trigger 0 native HTTP uploads", 0, server.requests.size)
                assertEquals("native uploader count must remain 0 in JS mode", 0L, engine.getUploader().chunksUploadedCount)
                assertEquals("both chunks must remain spooled awaiting JS ack", 2, engine.drainSpool(10).size)

                val dec0 = RtrpCodec.decodeChunk(decodeRfc4648(emittedChunkEvents[0].getString("payloadBase64")!!))
                val dec1 = RtrpCodec.decodeChunk(decodeRfc4648(emittedChunkEvents[1].getString("payloadBase64")!!))
                assertEquals(sessionId, dec0.header.sessionId)
                assertEquals(0L, dec0.header.chunkSeq)
                assertFalse(dec0.header.isFinal)
                assertEquals(1L, dec1.header.chunkSeq)
                assertTrue(dec1.header.isFinal)
            } finally {
                engine.getUploader().shutdown()
                server.stop()
                spoolDir.deleteRecursively()
            }
        }
    }
}
