package com.ratata.replay.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.Random

class ThrottleAndCircuitBreakerTest {

    @Test
    fun `DeviceThrottleController maps lowRam, trimMemory, battery, thermal, and lifecycle transitions`() {
        val ctrl = DeviceThrottleController(isLowRamDevice = false)
        val normal = ctrl.currentDecision()
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, normal.level)
        assertEquals(250L, normal.captureIntervalMs)
        assertEquals(512, normal.maxNodesPerFrame)
        assertFalse(normal.shouldReleaseBuffers)

        // Low-RAM device -> throttled 1000ms + 256 nodes + DEVICE_FLAG_LOW_RAM
        val lowRam = ctrl.setLowRamDevice(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, lowRam.level)
        assertEquals(1_000L, lowRam.captureIntervalMs)
        assertEquals(256, lowRam.maxNodesPerFrame)
        assertTrue((lowRam.deviceFlags and RtrpConstants.DEVICE_FLAG_LOW_RAM) != 0)
        assertEquals(LifecycleState.LOW_MEMORY_THROTTLE, lowRam.lifecycleTransition)

        // Reset lowRam, test TRIM_MEMORY_RUNNING_LOW -> throttled + release buffers + 256 cap
        ctrl.setLowRamDevice(false)
        val trimLow = ctrl.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, trimLow.level)
        assertEquals(256, trimLow.maxNodesPerFrame)
        assertTrue(trimLow.shouldReleaseBuffers)

        // TRIM_MEMORY_RUNNING_CRITICAL -> PAUSED
        val trimCrit = ctrl.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, trimCrit.level)
        assertEquals("memory_critical", trimCrit.reason)
        assertEquals(LifecycleState.PAUSED, trimCrit.lifecycleTransition)

        // Clear memory pressure -> NORMAL
        val recovered = ctrl.clearMemoryPressure()
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, recovered.level)
        assertEquals(LifecycleState.RESUMED, recovered.lifecycleTransition)

        // Battery < 15% -> THROTTLED (LOW_BATTERY_THROTTLE)
        val lowBatt = ctrl.onBatteryChanged(12, isPowerSave = false)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, lowBatt.level)
        assertEquals(LifecycleState.LOW_BATTERY_THROTTLE, lowBatt.lifecycleTransition)
        assertTrue((lowBatt.deviceFlags and RtrpConstants.DEVICE_FLAG_POWER_SAVE) != 0)

        // Battery < 5% -> PAUSED
        val critBatt = ctrl.onBatteryChanged(4, isPowerSave = false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, critBatt.level)
        assertEquals("battery_critical", critBatt.reason)

        // Thermal severe -> PAUSED even with full battery
        ctrl.onBatteryChanged(90, isPowerSave = false)
        val thermalSevere = ctrl.onThermalStatusChanged(DeviceThrottleController.THERMAL_SEVERE)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, thermalSevere.level)
        assertTrue((thermalSevere.deviceFlags and RtrpConstants.DEVICE_FLAG_THERMAL_THROTTLED) != 0)

        // Foreground/background transition
        ctrl.onThermalStatusChanged(DeviceThrottleController.THERMAL_NONE)
        val bg = ctrl.onForegroundChanged(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bg.level)
        assertEquals("background", bg.reason)
        assertEquals(LifecycleState.BACKGROUND, bg.lifecycleTransition)
        assertTrue(bg.shouldReleaseBuffers)
    }

    @Test
    fun `CircuitBreaker trips OPEN on 5 consecutive Throwables, latches session-wide, and resets cleanly`() {
        var tripCalls = 0
        var errorCalls = 0
        val cb = CircuitBreaker(
            maxConsecutiveFailures = 5,
            onTrip = { _, _ -> tripCalls++ },
            onError = { _, _, _ -> errorCalls++ },
        )

        // 4 consecutive failures then 1 success must reset counter
        repeat(4) {
            val v = cb.guard(-1) { throw RuntimeException("transient $it") }
            assertEquals(-1, v)
        }
        assertFalse(cb.isOpen)
        assertEquals(4, cb.failureCount)
        assertEquals(42, cb.guard(-1) { 42 })
        assertEquals(0, cb.failureCount)

        // Now 5 consecutive failures including java.lang.Error (Throwable!)
        repeat(4) {
            cb.guardUnit { throw IllegalStateException("fail $it") }
        }
        assertFalse(cb.isOpen)
        cb.guardUnit { throw AssertionError("fatal error 5") }
        assertTrue(cb.isOpen)
        assertEquals(5, cb.failureCount)
        assertEquals(1, tripCalls)
        assertEquals(9, errorCalls)

        // Once OPEN, guarded block MUST NOT execute
        var invokedAfterTrip = false
        val skipped = cb.guard("fallback") {
            invokedAfterTrip = true
            "ran"
        }
        assertEquals("fallback", skipped)
        assertFalse(invokedAfterTrip)
        assertEquals(1, tripCalls)

        // Explicit reset re-closes circuit
        cb.reset()
        assertFalse(cb.isOpen)
        assertEquals(0, cb.failureCount)
        assertEquals("ok", cb.guard("fallback") { "ok" })
    }

    @Test
    fun `onForegroundChanged(true) clears all background-LRU trim levels but preserves foreground running trim levels`() {
        val bgTrimLevels = listOf(
            DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN,
            DeviceThrottleController.TRIM_MEMORY_BACKGROUND,
            DeviceThrottleController.TRIM_MEMORY_MODERATE,
            DeviceThrottleController.TRIM_MEMORY_COMPLETE,
        )

        for (trimLevel in bgTrimLevels) {
            val ctrl = DeviceThrottleController(isLowRamDevice = false)
            val bg = ctrl.onForegroundChanged(false)
            assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bg.level)
            assertEquals("background", bg.reason)
            assertEquals(LifecycleState.BACKGROUND, bg.lifecycleTransition)

            val trimmed = ctrl.onTrimMemory(trimLevel)
            assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, trimmed.level)
            assertEquals("background", trimmed.reason)
            assertTrue(trimmed.shouldReleaseBuffers)
            assertEquals(null, trimmed.lifecycleTransition)

            val fg = ctrl.onForegroundChanged(true)
            assertEquals(
                DeviceThrottleController.ThrottleLevel.NORMAL,
                fg.level,
                "Returning to foreground must clear trim level $trimLevel",
            )
            assertEquals(null, fg.reason)
            assertFalse(fg.shouldReleaseBuffers)
            assertEquals(DeviceThrottleController.NORMAL_MAX_NODES, fg.maxNodesPerFrame)
            assertEquals(LifecycleState.RESUMED, fg.lifecycleTransition)
        }

        // Low-RAM device returning from background + TRIM_MEMORY_BACKGROUND recovers to THROTTLED with RESUMED
        val lowRamCtrl = DeviceThrottleController(isLowRamDevice = true)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, lowRamCtrl.currentDecision().level)
        lowRamCtrl.onForegroundChanged(false)
        lowRamCtrl.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_BACKGROUND)
        val lowRamFg = lowRamCtrl.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, lowRamFg.level)
        assertEquals("low_ram_device", lowRamFg.reason)
        assertEquals(LifecycleState.RESUMED, lowRamFg.lifecycleTransition)

        // Foreground running trim levels (< TRIM_MEMORY_UI_HIDDEN) MUST NOT be wiped by a bare foreground toggle
        val fgCritCtrl = DeviceThrottleController(isLowRamDevice = false)
        val crit = fgCritCtrl.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, crit.level)
        assertEquals("memory_critical", crit.reason)

        val bareFg = fgCritCtrl.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bareFg.level)
        assertEquals("memory_critical", bareFg.reason)
        assertEquals(null, bareFg.lifecycleTransition)

        // Foreground RUNNING_LOW also stays throttled across a bare foreground toggle
        val fgLowCtrl = DeviceThrottleController(isLowRamDevice = false)
        val low = fgLowCtrl.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, low.level)
        val bareFgLow = fgLowCtrl.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, bareFgLow.level)
        assertEquals("low_memory", bareFgLow.reason)
    }

    @Test
    fun `explicitPause and memory_critical combine safely with background and foreground transitions`() {
        // Case 1: explicitPaused -> background -> clear explicitPause while still backgrounded -> foreground
        val ctrl1 = DeviceThrottleController(isLowRamDevice = false)
        val paused1 = ctrl1.setExplicitPause(true, "privacy_screen")
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, paused1.level)
        assertEquals("privacy_screen", paused1.reason)
        assertEquals(LifecycleState.PAUSED, paused1.lifecycleTransition)

        val bg1 = ctrl1.onForegroundChanged(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bg1.level)
        assertEquals("privacy_screen", bg1.reason)
        assertTrue(bg1.shouldReleaseBuffers)
        assertEquals(null, bg1.lifecycleTransition)

        val unpausedWhileBg = ctrl1.setExplicitPause(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, unpausedWhileBg.level)
        assertEquals("background", unpausedWhileBg.reason)
        assertEquals(null, unpausedWhileBg.lifecycleTransition)

        val fg1 = ctrl1.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, fg1.level)
        assertEquals(null, fg1.reason)
        assertEquals(LifecycleState.RESUMED, fg1.lifecycleTransition)

        // Case 2: explicitPaused -> background -> foreground while still explicitPaused -> clear explicitPause
        val ctrl2 = DeviceThrottleController(isLowRamDevice = false)
        ctrl2.setExplicitPause(true, "privacy_screen")
        ctrl2.onForegroundChanged(false)
        val fgStillPaused = ctrl2.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, fgStillPaused.level)
        assertEquals("privacy_screen", fgStillPaused.reason)
        assertEquals(null, fgStillPaused.lifecycleTransition)
        assertTrue(ctrl2.isInForeground)

        val resumedAfterFg = ctrl2.setExplicitPause(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, resumedAfterFg.level)
        assertEquals(null, resumedAfterFg.reason)
        assertEquals(LifecycleState.RESUMED, resumedAfterFg.lifecycleTransition)

        // Case 3: RUNNING_CRITICAL -> background -> trim(0) while still backgrounded -> foreground
        val ctrl3 = DeviceThrottleController(isLowRamDevice = false)
        val crit3 = ctrl3.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, crit3.level)
        assertEquals("memory_critical", crit3.reason)

        val bg3 = ctrl3.onForegroundChanged(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bg3.level)
        assertEquals("background", bg3.reason)

        val clearedWhileBg = ctrl3.onTrimMemory(0)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, clearedWhileBg.level)
        assertEquals("background", clearedWhileBg.reason)
        assertEquals(null, clearedWhileBg.lifecycleTransition)

        val fg3 = ctrl3.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, fg3.level)
        assertEquals(null, fg3.reason)
        assertEquals(LifecycleState.RESUMED, fg3.lifecycleTransition)
    }

    @Test
    fun `trimMemory recovery from RUNNING_CRITICAL to zero, negative, or RUNNING_MODERATE emits RESUMED`() {
        // Recovery to NORMAL via 0
        val ctrlZero = DeviceThrottleController(isLowRamDevice = false)
        assertEquals(
            DeviceThrottleController.ThrottleLevel.PAUSED,
            ctrlZero.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL).level,
        )
        val recZero = ctrlZero.onTrimMemory(0)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, recZero.level)
        assertEquals(null, recZero.reason)
        assertFalse(recZero.shouldReleaseBuffers)
        assertEquals(LifecycleState.RESUMED, recZero.lifecycleTransition)

        // Recovery to NORMAL via negative trim level (normalized to TRIM_MEMORY_NONE)
        val ctrlNeg = DeviceThrottleController(isLowRamDevice = false)
        ctrlNeg.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        val recNeg = ctrlNeg.onTrimMemory(-10)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, recNeg.level)
        assertEquals(null, recNeg.reason)
        assertEquals(LifecycleState.RESUMED, recNeg.lifecycleTransition)

        // Recovery to THROTTLED via TRIM_MEMORY_RUNNING_MODERATE
        val ctrlMod = DeviceThrottleController(isLowRamDevice = false)
        ctrlMod.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        val recMod = ctrlMod.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_MODERATE)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, recMod.level)
        assertEquals("low_memory", recMod.reason)
        assertEquals(DeviceThrottleController.DEFAULT_THROTTLED_INTERVAL_MS, recMod.captureIntervalMs)
        assertEquals(LifecycleState.RESUMED, recMod.lifecycleTransition)

        // Recovery to THROTTLED via TRIM_MEMORY_RUNNING_LOW
        val ctrlLow = DeviceThrottleController(isLowRamDevice = false)
        ctrlLow.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        val recLow = ctrlLow.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, recLow.level)
        assertEquals("low_memory", recLow.reason)
        assertEquals(DeviceThrottleController.LOW_RAM_MAX_NODES, recLow.maxNodesPerFrame)
        assertEquals(LifecycleState.RESUMED, recLow.lifecycleTransition)
    }

    @Test
    fun `TRIM_MEMORY_UI_HIDDEN while in foreground always pauses and never unpauses RUNNING_CRITICAL or RUNNING_LOW`() {
        // 1. NORMAL -> TRIM_MEMORY_UI_HIDDEN (20) -> PAUSED("ui_hidden"), then clears cleanly on fg return or trim(0)
        val fromNormal = DeviceThrottleController(isLowRamDevice = false)
        val hiddenFromNormal = fromNormal.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, hiddenFromNormal.level)
        assertEquals("ui_hidden", hiddenFromNormal.reason)
        assertEquals(Long.MAX_VALUE, hiddenFromNormal.captureIntervalMs)
        assertEquals(DeviceThrottleController.LOW_RAM_MAX_NODES, hiddenFromNormal.maxNodesPerFrame)
        assertTrue(hiddenFromNormal.shouldReleaseBuffers)
        assertEquals(LifecycleState.PAUSED, hiddenFromNormal.lifecycleTransition)

        val fgCleared = fromNormal.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, fgCleared.level)
        assertEquals(null, fgCleared.reason)
        assertFalse(fgCleared.shouldReleaseBuffers)
        assertEquals(DeviceThrottleController.NORMAL_MAX_NODES, fgCleared.maxNodesPerFrame)
        assertEquals(LifecycleState.RESUMED, fgCleared.lifecycleTransition)

        // 2. RUNNING_LOW (10, THROTTLED) -> TRIM_MEMORY_UI_HIDDEN (20) -> PAUSED (NEVER NORMAL!)
        val fromLow = DeviceThrottleController(isLowRamDevice = false)
        val low = fromLow.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, low.level)
        val hiddenFromLow = fromLow.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, hiddenFromLow.level)
        assertEquals("ui_hidden", hiddenFromLow.reason)
        assertTrue(hiddenFromLow.shouldReleaseBuffers)
        assertEquals(LifecycleState.PAUSED, hiddenFromLow.lifecycleTransition)

        val trimZeroCleared = fromLow.onTrimMemory(0)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, trimZeroCleared.level)
        assertEquals(null, trimZeroCleared.reason)
        assertEquals(LifecycleState.RESUMED, trimZeroCleared.lifecycleTransition)

        // 3. RUNNING_CRITICAL (15, PAUSED) -> TRIM_MEMORY_UI_HIDDEN (20) -> MUST STAY PAUSED with NO RESUMED event!
        val fromCrit = DeviceThrottleController(isLowRamDevice = false)
        val crit = fromCrit.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, crit.level)
        assertEquals("memory_critical", crit.reason)

        val hiddenFromCrit = fromCrit.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, hiddenFromCrit.level)
        assertEquals("ui_hidden", hiddenFromCrit.reason)
        assertEquals(Long.MAX_VALUE, hiddenFromCrit.captureIntervalMs)
        assertTrue(hiddenFromCrit.shouldReleaseBuffers)
        assertEquals(null, hiddenFromCrit.lifecycleTransition)

        // Subsequent onForegroundChanged(false) -> reason becomes "background", still PAUSED with no transition
        val bgAfterHidden = fromCrit.onForegroundChanged(false)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, bgAfterHidden.level)
        assertEquals("background", bgAfterHidden.reason)
        assertEquals(null, bgAfterHidden.lifecycleTransition)

        // Returning to foreground clears UI_HIDDEN and recovers cleanly
        val resumedAfterBg = fromCrit.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.NORMAL, resumedAfterBg.level)
        assertEquals(null, resumedAfterBg.reason)
        assertEquals(LifecycleState.RESUMED, resumedAfterBg.lifecycleTransition)

        // 4. Low-RAM device: RUNNING_CRITICAL -> UI_HIDDEN -> fg return recovers to THROTTLED with RESUMED
        val lowRam = DeviceThrottleController(isLowRamDevice = true)
        lowRam.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL)
        val lowRamHidden = lowRam.onTrimMemory(DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(DeviceThrottleController.ThrottleLevel.PAUSED, lowRamHidden.level)
        assertEquals("ui_hidden", lowRamHidden.reason)
        assertEquals(null, lowRamHidden.lifecycleTransition)

        val lowRamFg = lowRam.onForegroundChanged(true)
        assertEquals(DeviceThrottleController.ThrottleLevel.THROTTLED, lowRamFg.level)
        assertEquals("low_ram_device", lowRamFg.reason)
        assertEquals(LifecycleState.RESUMED, lowRamFg.lifecycleTransition)
    }

    @Test
    fun `DeviceThrottleController randomized state-machine fuzzing preserves all invariants including UI_HIDDEN`() {
        val trimLevels = intArrayOf(
            -5,
            DeviceThrottleController.TRIM_MEMORY_NONE,
            DeviceThrottleController.TRIM_MEMORY_RUNNING_MODERATE,
            DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW,
            DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL,
            DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN,
            DeviceThrottleController.TRIM_MEMORY_BACKGROUND,
            DeviceThrottleController.TRIM_MEMORY_MODERATE,
            DeviceThrottleController.TRIM_MEMORY_COMPLETE,
        )
        val batteryLevels = intArrayOf(0, 3, 4, 5, 14, 15, 50, 100)
        val thermalLevels = intArrayOf(
            DeviceThrottleController.THERMAL_NONE,
            DeviceThrottleController.THERMAL_LIGHT,
            DeviceThrottleController.THERMAL_MODERATE,
            DeviceThrottleController.THERMAL_SEVERE,
            DeviceThrottleController.THERMAL_CRITICAL,
        )

        val seeds = longArrayOf(42L, 1337L, 9001L)
        for (initialLowRam in listOf(false, true)) {
            for (seed in seeds) {
                val rng = Random(seed)
                val ctrl = DeviceThrottleController(isLowRamDevice = initialLowRam)

                // Independent reference model tracking exact state
                var mLowRam = initialLowRam
                var mTrim = DeviceThrottleController.TRIM_MEMORY_NONE
                var mBattery = 100
                var mPowerSave = false
                var mThermal = DeviceThrottleController.THERMAL_NONE
                var mInFg = true
                var mExplicitPaused = false
                var mExplicitReason: String? = null
                var prevLevel = if (initialLowRam) {
                    DeviceThrottleController.ThrottleLevel.THROTTLED
                } else {
                    DeviceThrottleController.ThrottleLevel.NORMAL
                }

                for (step in 0 until 1_000) {
                    val decision = when (rng.nextInt(8)) {
                        0 -> {
                            val next = rng.nextBoolean()
                            mLowRam = next
                            ctrl.setLowRamDevice(next)
                        }
                        1 -> {
                            val raw = trimLevels[rng.nextInt(trimLevels.size)]
                            mTrim = if (raw <= 0) DeviceThrottleController.TRIM_MEMORY_NONE else raw
                            ctrl.onTrimMemory(raw)
                        }
                        2 -> {
                            mTrim = DeviceThrottleController.TRIM_MEMORY_NONE
                            ctrl.clearMemoryPressure()
                        }
                        3 -> {
                            val pct = batteryLevels[rng.nextInt(batteryLevels.size)]
                            val ps = rng.nextBoolean()
                            mBattery = pct.coerceIn(0, 100)
                            mPowerSave = ps
                            ctrl.onBatteryChanged(pct, ps)
                        }
                        4 -> {
                            val ps = rng.nextBoolean()
                            mPowerSave = ps
                            ctrl.onPowerSaveChanged(ps)
                        }
                        5 -> {
                            val th = thermalLevels[rng.nextInt(thermalLevels.size)]
                            mThermal = th
                            ctrl.onThermalStatusChanged(th)
                        }
                        6 -> {
                            val fg = rng.nextBoolean()
                            mInFg = fg
                            if (fg && mTrim >= DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN) {
                                mTrim = DeviceThrottleController.TRIM_MEMORY_NONE
                            }
                            ctrl.onForegroundChanged(fg)
                        }
                        else -> {
                            val paused = rng.nextBoolean()
                            val reason = if (paused) "custom_${step % 3}" else null
                            mExplicitPaused = paused
                            mExplicitReason = if (paused) (reason ?: "manual") else null
                            ctrl.setExplicitPause(paused, reason)
                        }
                    }

                    val expectedPauseReason = when {
                        mExplicitPaused -> mExplicitReason ?: "manual"
                        !mInFg -> "background"
                        mTrim == DeviceThrottleController.TRIM_MEMORY_UI_HIDDEN -> "ui_hidden"
                        mTrim >= DeviceThrottleController.TRIM_MEMORY_RUNNING_CRITICAL -> "memory_critical"
                        mThermal >= DeviceThrottleController.THERMAL_SEVERE -> "thermal_severe"
                        mBattery < 5 -> "battery_critical"
                        else -> null
                    }
                    val expectedThrottleReason = if (expectedPauseReason == null) {
                        when {
                            mTrim >= DeviceThrottleController.TRIM_MEMORY_RUNNING_MODERATE -> "low_memory"
                            mLowRam -> "low_ram_device"
                            mPowerSave -> "power_save"
                            mBattery < 15 -> "low_battery"
                            mThermal >= DeviceThrottleController.THERMAL_MODERATE -> "thermal_moderate"
                            else -> null
                        }
                    } else {
                        null
                    }
                    val expectedLevel = when {
                        expectedPauseReason != null -> DeviceThrottleController.ThrottleLevel.PAUSED
                        expectedThrottleReason != null -> DeviceThrottleController.ThrottleLevel.THROTTLED
                        else -> DeviceThrottleController.ThrottleLevel.NORMAL
                    }
                    val expectedShouldRelease =
                        mTrim >= DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW || !mInFg
                    val expectedMaxNodes = if (mLowRam || mTrim >= DeviceThrottleController.TRIM_MEMORY_RUNNING_LOW) {
                        DeviceThrottleController.LOW_RAM_MAX_NODES
                    } else {
                        DeviceThrottleController.NORMAL_MAX_NODES
                    }

                    val ctx = "lowRam=$initialLowRam seed=$seed step=$step mTrim=$mTrim mInFg=$mInFg"
                    assertEquals(expectedLevel, decision.level, "level mismatch ($ctx)")
                    assertEquals(expectedPauseReason ?: expectedThrottleReason, decision.reason, "reason mismatch ($ctx)")
                    assertEquals(expectedShouldRelease, decision.shouldReleaseBuffers, "shouldRelease mismatch ($ctx)")
                    assertEquals(expectedMaxNodes, decision.maxNodesPerFrame, "maxNodes mismatch ($ctx)")

                    // Invariant: NEVER NORMAL when shouldReleaseBuffers == true or trim >= RUNNING_MODERATE
                    if (decision.level == DeviceThrottleController.ThrottleLevel.NORMAL) {
                        assertFalse(decision.shouldReleaseBuffers, "NORMAL must never have shouldReleaseBuffers=true ($ctx)")
                        assertEquals(DeviceThrottleController.NORMAL_MAX_NODES, decision.maxNodesPerFrame, "NORMAL must use 512 nodes ($ctx)")
                    }
                    // Invariant: Lifecycle transition emitted iff level changed
                    if (decision.level == prevLevel) {
                        assertEquals(null, decision.lifecycleTransition, "same level must emit null transition ($ctx)")
                    } else if (prevLevel == DeviceThrottleController.ThrottleLevel.PAUSED) {
                        assertEquals(LifecycleState.RESUMED, decision.lifecycleTransition, "PAUSED->active must emit RESUMED ($ctx)")
                    }
                    prevLevel = decision.level
                }
            }
        }
    }
}
