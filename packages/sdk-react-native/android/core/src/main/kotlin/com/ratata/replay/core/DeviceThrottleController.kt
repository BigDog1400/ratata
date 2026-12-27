package com.ratata.replay.core

/**
 * Pure device-health and memory/battery/thermal throttling state machine for low-end Android devices.
 *
 * Maps Android signals (`isLowRamDevice`, `onTrimMemory`, battery level, power-save mode,
 * thermal status, foreground/background) into deterministic capture cadence (`250 ms` / `1000 ms` / paused),
 * node caps (`512` / `256`), and buffer-release signals.
 */
class DeviceThrottleController(
    isLowRamDevice: Boolean = false,
    private val normalIntervalMs: Long = DEFAULT_NORMAL_INTERVAL_MS,
    private val throttledIntervalMs: Long = DEFAULT_THROTTLED_INTERVAL_MS,
) {
    companion object {
        const val DEFAULT_NORMAL_INTERVAL_MS: Long = 250L
        const val DEFAULT_THROTTLED_INTERVAL_MS: Long = 1_000L
        const val NORMAL_MAX_NODES: Int = 512
        const val LOW_RAM_MAX_NODES: Int = 256

        // Mirrors platform ComponentCallbacks2 trim-memory level constants (pure Kotlin, zero platform imports)
        const val TRIM_MEMORY_NONE: Int = 0
        const val TRIM_MEMORY_RUNNING_MODERATE: Int = 5
        const val TRIM_MEMORY_RUNNING_LOW: Int = 10
        const val TRIM_MEMORY_RUNNING_CRITICAL: Int = 15
        const val TRIM_MEMORY_UI_HIDDEN: Int = 20
        const val TRIM_MEMORY_BACKGROUND: Int = 40
        const val TRIM_MEMORY_MODERATE: Int = 60
        const val TRIM_MEMORY_COMPLETE: Int = 80

        // Mirrors platform PowerManager thermal status constants (pure Kotlin)
        const val THERMAL_NONE: Int = 0
        const val THERMAL_LIGHT: Int = 1
        const val THERMAL_MODERATE: Int = 2
        const val THERMAL_SEVERE: Int = 3
        const val THERMAL_CRITICAL: Int = 4
        const val THERMAL_EMERGENCY: Int = 5
        const val THERMAL_SHUTDOWN: Int = 6
    }

    enum class ThrottleLevel {
        NORMAL,
        THROTTLED,
        PAUSED,
    }

    data class ThrottleDecision(
        val level: ThrottleLevel,
        val captureIntervalMs: Long,
        val maxNodesPerFrame: Int,
        val shouldReleaseBuffers: Boolean,
        val reason: String?,
        val lifecycleTransition: LifecycleState?,
        val deviceFlags: Int,
    )

    @Volatile
    private var lowRamDevice: Boolean = isLowRamDevice

    @Volatile
    private var trimMemoryLevel: Int = TRIM_MEMORY_NONE

    @Volatile
    private var batteryPercent: Int = 100

    @Volatile
    private var powerSaveMode: Boolean = false

    @Volatile
    private var thermalStatus: Int = THERMAL_NONE

    @Volatile
    private var inForeground: Boolean = true

    @Volatile
    private var explicitPaused: Boolean = false

    @Volatile
    private var explicitPauseReason: String? = null

    @Volatile
    private var lastLevel: ThrottleLevel = if (isLowRamDevice) ThrottleLevel.THROTTLED else ThrottleLevel.NORMAL

    val isLowRam: Boolean get() = lowRamDevice
    val isInForeground: Boolean get() = inForeground
    val isExplicitlyPaused: Boolean get() = explicitPaused

    @Synchronized
    fun setLowRamDevice(lowRam: Boolean): ThrottleDecision {
        lowRamDevice = lowRam
        return evaluate()
    }

    @Synchronized
    fun onTrimMemory(level: Int): ThrottleDecision {
        trimMemoryLevel = if (level <= 0) TRIM_MEMORY_NONE else level
        return evaluate()
    }

    @Synchronized
    fun clearMemoryPressure(): ThrottleDecision {
        trimMemoryLevel = TRIM_MEMORY_NONE
        return evaluate()
    }

    @Synchronized
    fun onBatteryChanged(percent: Int, isPowerSave: Boolean = powerSaveMode): ThrottleDecision {
        batteryPercent = percent.coerceIn(0, 100)
        powerSaveMode = isPowerSave
        return evaluate()
    }

    @Synchronized
    fun onPowerSaveChanged(isPowerSave: Boolean): ThrottleDecision {
        powerSaveMode = isPowerSave
        return evaluate()
    }

    @Synchronized
    fun onThermalStatusChanged(status: Int): ThrottleDecision {
        thermalStatus = status
        return evaluate()
    }

    @Synchronized
    fun onForegroundChanged(foreground: Boolean): ThrottleDecision {
        inForeground = foreground
        if (foreground && trimMemoryLevel >= TRIM_MEMORY_UI_HIDDEN) {
            // Returning to foreground clears all background-LRU trim markers
            // (UI_HIDDEN=20, BACKGROUND=40, MODERATE=60, COMPLETE=80) while preserving
            // foreground running trim levels (RUNNING_MODERATE/LOW/CRITICAL < 20).
            trimMemoryLevel = TRIM_MEMORY_NONE
        }
        return evaluate()
    }

    @Synchronized
    fun setExplicitPause(paused: Boolean, reason: String? = null): ThrottleDecision {
        explicitPaused = paused
        explicitPauseReason = if (paused) (reason ?: "manual") else null
        return evaluate()
    }

    @Synchronized
    fun currentDecision(): ThrottleDecision = evaluate(recordTransition = false)

    @Synchronized
    private fun evaluate(recordTransition: Boolean = true): ThrottleDecision {
        var devFlags = 0
        if (lowRamDevice || trimMemoryLevel >= TRIM_MEMORY_RUNNING_MODERATE) {
            devFlags = devFlags or RtrpConstants.DEVICE_FLAG_LOW_RAM
        }
        if (powerSaveMode || batteryPercent < 15) {
            devFlags = devFlags or RtrpConstants.DEVICE_FLAG_POWER_SAVE
        }
        if (thermalStatus >= THERMAL_MODERATE) {
            devFlags = devFlags or RtrpConstants.DEVICE_FLAG_THERMAL_THROTTLED
        }

        val maxNodes = if (lowRamDevice || trimMemoryLevel >= TRIM_MEMORY_RUNNING_LOW) {
            LOW_RAM_MAX_NODES
        } else {
            NORMAL_MAX_NODES
        }

        val shouldRelease = trimMemoryLevel >= TRIM_MEMORY_RUNNING_LOW || !inForeground

        val pauseReason: String? = when {
            explicitPaused -> explicitPauseReason ?: "manual"
            !inForeground -> "background"
            trimMemoryLevel == TRIM_MEMORY_UI_HIDDEN -> "ui_hidden"
            trimMemoryLevel >= TRIM_MEMORY_RUNNING_CRITICAL -> "memory_critical"
            thermalStatus >= THERMAL_SEVERE -> "thermal_severe"
            batteryPercent < 5 -> "battery_critical"
            else -> null
        }

        val throttleReason: String? = if (pauseReason == null) {
            when {
                trimMemoryLevel >= TRIM_MEMORY_RUNNING_MODERATE -> "low_memory"
                lowRamDevice -> "low_ram_device"
                powerSaveMode -> "power_save"
                batteryPercent < 15 -> "low_battery"
                thermalStatus >= THERMAL_MODERATE -> "thermal_moderate"
                else -> null
            }
        } else null

        val newLevel = when {
            pauseReason != null -> ThrottleLevel.PAUSED
            throttleReason != null -> ThrottleLevel.THROTTLED
            else -> ThrottleLevel.NORMAL
        }

        val transition: LifecycleState? = if (recordTransition && newLevel != lastLevel) {
            when (newLevel) {
                ThrottleLevel.PAUSED -> if (pauseReason == "background") LifecycleState.BACKGROUND else LifecycleState.PAUSED
                ThrottleLevel.THROTTLED -> if (lastLevel == ThrottleLevel.PAUSED) {
                    LifecycleState.RESUMED
                } else {
                    when (throttleReason) {
                        "low_battery", "power_save" -> LifecycleState.LOW_BATTERY_THROTTLE
                        else -> LifecycleState.LOW_MEMORY_THROTTLE
                    }
                }
                ThrottleLevel.NORMAL -> if (lastLevel == ThrottleLevel.PAUSED) LifecycleState.RESUMED else LifecycleState.FOREGROUND
            }
        } else null

        if (recordTransition) {
            lastLevel = newLevel
        }

        val interval = when (newLevel) {
            ThrottleLevel.NORMAL -> normalIntervalMs
            ThrottleLevel.THROTTLED -> throttledIntervalMs
            ThrottleLevel.PAUSED -> Long.MAX_VALUE
        }

        return ThrottleDecision(
            level = newLevel,
            captureIntervalMs = interval,
            maxNodesPerFrame = maxNodes,
            shouldReleaseBuffers = shouldRelease,
            reason = pauseReason ?: throttleReason,
            lifecycleTransition = transition,
            deviceFlags = devFlags,
        )
    }
}
