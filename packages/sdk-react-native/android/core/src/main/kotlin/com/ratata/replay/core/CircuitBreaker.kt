package com.ratata.replay.core

/**
 * Thread-safe session circuit breaker isolating replay capture from host-app crashes.
 *
 * Wraps arbitrary blocks catching any [Throwable]. After [maxConsecutiveFailures] (default `5`)
 * consecutive failures, latches `OPEN` for the remainder of the session, invokes [onTrip]
 * strictly once, and skips subsequent guarded calls until explicitly [reset].
 */
class CircuitBreaker(
    val maxConsecutiveFailures: Int = DEFAULT_MAX_CONSECUTIVE_FAILURES,
    private val onTrip: ((Throwable, Int) -> Unit)? = null,
    private val onError: ((Throwable, Int, Boolean) -> Unit)? = null,
) {
    companion object {
        const val DEFAULT_MAX_CONSECUTIVE_FAILURES: Int = 5
    }

    private val lock = Any()
    private var open: Boolean = false
    private var consecutiveFailures: Int = 0
    private var lastError: Throwable? = null

    val isOpen: Boolean
        get() = synchronized(lock) { open }

    val failureCount: Int
        get() = synchronized(lock) { consecutiveFailures }

    val lastFailure: Throwable?
        get() = synchronized(lock) { lastError }

    /**
     * Executes [block] if the circuit is closed. On success, resets consecutive failure count to `0`.
     * On any [Throwable], increments failure count, trips `OPEN` at [maxConsecutiveFailures],
     * notifies callbacks safely, and returns [fallback].
     */
    fun <T> guard(fallback: T, block: () -> T): T {
        synchronized(lock) {
            if (open) return fallback
        }
        return try {
            val result = block()
            recordSuccess()
            result
        } catch (t: Throwable) {
            recordFailure(t)
            fallback
        }
    }

    /** Convenience overload returning `Unit` when guarded code throws or circuit is open. */
    fun guardUnit(block: () -> Unit): Boolean {
        return guard(false) {
            block()
            true
        }
    }

    fun recordSuccess() {
        synchronized(lock) {
            if (!open) {
                consecutiveFailures = 0
            }
        }
    }

    fun recordFailure(t: Throwable): Boolean {
        val trippedNow: Boolean
        val count: Int
        synchronized(lock) {
            if (open) return true
            consecutiveFailures++
            lastError = t
            count = consecutiveFailures
            if (consecutiveFailures >= maxConsecutiveFailures) {
                open = true
                trippedNow = true
            } else {
                trippedNow = false
            }
        }
        try {
            onError?.invoke(t, count, trippedNow)
        } catch (_: Throwable) {
            // Never let error listener crash host app
        }
        if (trippedNow) {
            try {
                onTrip?.invoke(t, count)
            } catch (_: Throwable) {
                // Never let trip listener crash host app
            }
        }
        return trippedNow
    }

    fun reset() {
        synchronized(lock) {
            open = false
            consecutiveFailures = 0
            lastError = null
        }
    }
}
