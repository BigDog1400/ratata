package com.ratata.reactnative

import com.ratata.replay.core.AtomicDiskSpool
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Native raw-binary `RTRP` v1 HTTP uploader using `java.net.HttpURLConnection` directly.
 *
 * Transport Guarantees:
 * - Zero OkHttp dependency; zero Base64-in-JSON wrapping on the wire.
 * - Transmits raw `RTRP` v1 bytes with:
 *   - `Content-Type: application/vnd.ratata.rtrp+bin`
 *   - `X-Ratata-Api-Key: <apiKey>`
 *   - `Idempotency-Key: <sessionId>:<windowId>:<chunkSeq>`
 * - Status policy:
 *   - `2xx` (`202 Accepted` etc.): ack & delete from [AtomicDiskSpool].
 *   - `400` / `413`: permanent drop (ack & delete so poison chunks never stall the spool).
 *   - `429`: honor `Retry-After` header without deleting.
 *   - `5xx` / IO errors: exponential backoff without deleting.
 */
class RtrpHttpUploader(
    private val spool: AtomicDiskSpool,
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val connectTimeoutMs: Int = DEFAULT_CONNECT_TIMEOUT_MS,
    private val readTimeoutMs: Int = DEFAULT_READ_TIMEOUT_MS,
    private val onUploadError: ((code: String, message: String) -> Unit)? = null,
) {
    companion object {
        const val CONTENT_TYPE_RTRP = "application/vnd.ratata.rtrp+bin"
        const val HEADER_API_KEY = "X-Ratata-Api-Key"
        const val HEADER_IDEMPOTENCY_KEY = "Idempotency-Key"
        const val DEFAULT_CONNECT_TIMEOUT_MS = 10_000
        const val DEFAULT_READ_TIMEOUT_MS = 15_000
        const val INITIAL_BACKOFF_MS = 1_000L
        const val MAX_BACKOFF_MS = 60_000L
        const val MAX_RETRY_AFTER_SEC = 300L
    }

    enum class UploadOutcome {
        ACCEPTED,
        DROPPED_PERMANENT,
        RATE_LIMITED,
        RETRYABLE_FAILURE,
        SKIPPED_NOT_CONFIGURED,
        SKIPPED_BACKOFF,
    }

    data class UploadResult(
        val outcome: UploadOutcome,
        val httpStatus: Int = 0,
        val retryAfterMs: Long = 0L,
        val errorMessage: String? = null,
    )

    data class DrainSummary(
        val uploadedCount: Int,
        val droppedCount: Int,
        val deferredCount: Int,
    )

    @Volatile
    private var host: String = ""

    @Volatile
    private var apiKey: String = ""

    @Volatile
    private var nextAllowedUploadMs: Long = 0L

    @Volatile
    private var consecutiveFailures: Int = 0

    @Volatile
    private var totalUploaded: Long = 0L

    private val draining = AtomicBoolean(false)
    private val drainRequested = AtomicBoolean(false)
    private val shutdown = AtomicBoolean(false)
    private var executor: ExecutorService? = null

    val chunksUploadedCount: Long get() = totalUploaded
    val backoffUntilMs: Long get() = nextAllowedUploadMs

    @Synchronized
    fun configure(host: String, apiKey: String) {
        this.host = host.trim().trimEnd('/')
        this.apiKey = apiKey.trim()
    }

    fun buildIngestUrl(): String {
        val h = host
        return if (h.endsWith("/api/v1/replay/ingest")) h else "$h/api/v1/replay/ingest"
    }

    /** Uploads a single [AtomicDiskSpool.SpooledChunk] synchronously via raw binary HTTP POST. */
    fun uploadChunk(chunk: AtomicDiskSpool.SpooledChunk): UploadResult {
        val currentHost = host
        val currentKey = apiKey
        if (currentHost.isEmpty() || currentKey.isEmpty()) {
            return UploadResult(UploadOutcome.SKIPPED_NOT_CONFIGURED)
        }
        val now = clockMs()
        if (now < nextAllowedUploadMs) {
            return UploadResult(UploadOutcome.SKIPPED_BACKOFF, retryAfterMs = nextAllowedUploadMs - now)
        }

        var conn: HttpURLConnection? = null
        return try {
            val url = URL(buildIngestUrl())
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = connectTimeoutMs
                readTimeout = readTimeoutMs
                useCaches = false
                setFixedLengthStreamingMode(chunk.payload.size)
                setRequestProperty("Content-Type", CONTENT_TYPE_RTRP)
                setRequestProperty(HEADER_API_KEY, currentKey)
                setRequestProperty(
                    HEADER_IDEMPOTENCY_KEY,
                    "${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}",
                )
            }

            conn.outputStream.use { os ->
                os.write(chunk.payload)
                os.flush()
            }

            val status = conn.responseCode
            // Drain response stream quietly to permit connection reuse
            try {
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                stream?.use { it.readBytes() }
            } catch (_: Throwable) {
                // Ignore response body read failures
            }

            when {
                status in 200..299 -> {
                    consecutiveFailures = 0
                    nextAllowedUploadMs = 0L
                    totalUploaded++
                    UploadResult(UploadOutcome.ACCEPTED, httpStatus = status)
                }
                status == 400 || status == 413 -> {
                    consecutiveFailures = 0
                    UploadResult(
                        UploadOutcome.DROPPED_PERMANENT,
                        httpStatus = status,
                        errorMessage = "permanent rejection HTTP $status",
                    )
                }
                status == 429 -> {
                    val retryAfterSec = parseRetryAfterSeconds(conn.getHeaderField("Retry-After"))
                    val delayMs = retryAfterSec * 1_000L
                    nextAllowedUploadMs = clockMs() + delayMs
                    UploadResult(
                        UploadOutcome.RATE_LIMITED,
                        httpStatus = status,
                        retryAfterMs = delayMs,
                        errorMessage = "HTTP 429 Retry-After=${retryAfterSec}s",
                    )
                }
                else -> {
                    val delayMs = computeBackoffMs()
                    nextAllowedUploadMs = clockMs() + delayMs
                    onUploadError?.invoke("http_$status", "replay ingest failed with HTTP $status")
                    UploadResult(
                        UploadOutcome.RETRYABLE_FAILURE,
                        httpStatus = status,
                        retryAfterMs = delayMs,
                        errorMessage = "HTTP $status",
                    )
                }
            }
        } catch (e: IOException) {
            val delayMs = computeBackoffMs()
            nextAllowedUploadMs = clockMs() + delayMs
            onUploadError?.invoke("network_error", e.message ?: "network I/O failure")
            UploadResult(
                UploadOutcome.RETRYABLE_FAILURE,
                retryAfterMs = delayMs,
                errorMessage = e.message,
            )
        } catch (t: Throwable) {
            val delayMs = computeBackoffMs()
            nextAllowedUploadMs = clockMs() + delayMs
            onUploadError?.invoke("upload_error", t.message ?: "unexpected upload error")
            UploadResult(
                UploadOutcome.RETRYABLE_FAILURE,
                retryAfterMs = delayMs,
                errorMessage = t.message,
            )
        } finally {
            try {
                conn?.disconnect()
            } catch (_: Throwable) {
                // Ignore disconnect errors
            }
        }
    }

    /** Drains up to [maxChunks] oldest chunks from [spool] synchronously. */
    fun drainPendingNow(maxChunks: Int = 16): DrainSummary {
        if (host.isEmpty() || apiKey.isEmpty()) {
            return DrainSummary(0, 0, spool.stats().chunkCount)
        }
        val batch = spool.peekBatch(maxChunks)
        var uploaded = 0
        var dropped = 0
        var deferred = 0

        for (i in batch.indices) {
            val chunk = batch[i]
            val res = uploadChunk(chunk)
            when (res.outcome) {
                UploadOutcome.ACCEPTED -> {
                    spool.ack(chunk.chunkId)
                    uploaded++
                }
                UploadOutcome.DROPPED_PERMANENT -> {
                    spool.ack(chunk.chunkId)
                    dropped++
                }
                UploadOutcome.RATE_LIMITED,
                UploadOutcome.RETRYABLE_FAILURE,
                UploadOutcome.SKIPPED_BACKOFF,
                UploadOutcome.SKIPPED_NOT_CONFIGURED,
                -> {
                    deferred = batch.size - i
                    break
                }
            }
        }
        return DrainSummary(uploaded, dropped, deferred)
    }

    /** Schedules an asynchronous drain on a single background daemon thread. */
    fun triggerUploadAsync(maxChunks: Int = 16) {
        if (shutdown.get() || host.isEmpty() || apiKey.isEmpty()) return
        val batchSize = maxChunks.coerceAtLeast(1)
        // Record re-drain intent BEFORE attempting to acquire draining so concurrent flushes
        // while an HTTP upload is mid-flight can NEVER strand a trailing chunk.
        drainRequested.set(true)
        if (!draining.compareAndSet(false, true)) return
        val exec = getOrCreateExecutor()
        if (exec == null) {
            draining.set(false)
            return
        }
        try {
            exec.execute {
                var lastSummary = DrainSummary(0, 0, 0)
                var hasMoreAfterBatch = false
                var completedNormally = false
                try {
                    do {
                        drainRequested.set(false)
                        lastSummary = drainPendingNow(batchSize)
                        val processed = lastSummary.uploadedCount + lastSummary.droppedCount
                        hasMoreAfterBatch = processed >= batchSize && spool.stats().chunkCount > 0
                    } while (
                        !shutdown.get() &&
                        lastSummary.deferredCount == 0 &&
                        (drainRequested.get() || hasMoreAfterBatch)
                    )
                    completedNormally = true
                } finally {
                    draining.set(false)
                    if (
                        completedNormally &&
                        !shutdown.get() &&
                        lastSummary.deferredCount == 0 &&
                        (drainRequested.get() || hasMoreAfterBatch)
                    ) {
                        triggerUploadAsync(batchSize)
                    }
                }
            }
        } catch (_: Throwable) {
            draining.set(false)
        }
    }

    @Synchronized
    fun shutdown() {
        shutdown.set(true)
        drainRequested.set(false)
        executor?.shutdownNow()
        executor = null
    }

    @Synchronized
    private fun getOrCreateExecutor(): ExecutorService? {
        if (shutdown.get()) return null
        val existing = executor
        if (existing != null && !existing.isShutdown) return existing
        val created = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "ratata-rtrp-uploader").apply { isDaemon = true }
        }
        executor = created
        return created
    }

    private fun computeBackoffMs(): Long {
        val shift = consecutiveFailures.coerceIn(0, 6)
        consecutiveFailures++
        return (INITIAL_BACKOFF_MS shl shift).coerceAtMost(MAX_BACKOFF_MS)
    }

    private fun parseRetryAfterSeconds(headerVal: String?): Long {
        val parsed = headerVal?.trim()?.toLongOrNull()
        if (parsed == null || parsed <= 0L) return 5L
        return parsed.coerceIn(1L, MAX_RETRY_AFTER_SEC)
    }
}
