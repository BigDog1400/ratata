package com.ratata.reactnative

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import com.ratata.replay.core.CaptureMode
import com.ratata.replay.core.MaskPolicyConfig

/**
 * Reads optional `AndroidManifest.xml` `<meta-data>` defaults written by the Expo config plugin
 * (`withRatata`) per `SCOPE.md` §1.
 */
data class RatataManifestConfig(
    val replayEnabled: Boolean = false,
    val captureMode: CaptureMode = CaptureMode.MOBILE_WIREFRAME,
    val maskAllTextInputs: Boolean = true,
    val maskAllText: Boolean = false,
    val maskAllImages: Boolean = false,
) {
    fun toMaskPolicyConfig(piiScrubber: Boolean = true): MaskPolicyConfig = MaskPolicyConfig(
        maskAllTextInputs = maskAllTextInputs,
        maskAllText = maskAllText,
        maskAllImages = maskAllImages,
        piiScrubber = piiScrubber,
    )

    companion object {
        const val KEY_REPLAY_ENABLED = "com.ratata.reactnative.REPLAY_ENABLED"
        const val KEY_CAPTURE_MODE = "com.ratata.reactnative.CAPTURE_MODE"
        const val KEY_MASK_ALL_TEXT_INPUTS = "com.ratata.reactnative.MASK_ALL_TEXT_INPUTS"
        const val KEY_MASK_ALL_TEXT = "com.ratata.reactnative.MASK_ALL_TEXT"
        const val KEY_MASK_ALL_IMAGES = "com.ratata.reactnative.MASK_ALL_IMAGES"

        fun load(context: Context): RatataManifestConfig {
            return try {
                val pm = context.packageManager
                val appInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.getApplicationInfo(
                        context.packageName,
                        PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
                    )
                } else {
                    @Suppress("DEPRECATION")
                    pm.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
                }
                val meta = appInfo.metaData ?: return RatataManifestConfig()
                val enabled = meta.getBoolean(KEY_REPLAY_ENABLED, false)
                val modeStr = meta.getString(KEY_CAPTURE_MODE)
                val captureMode = when (modeStr) {
                    "mobile_wireframe_tiles" -> CaptureMode.MOBILE_WIREFRAME_TILES
                    else -> CaptureMode.MOBILE_WIREFRAME
                }
                RatataManifestConfig(
                    replayEnabled = enabled,
                    captureMode = captureMode,
                    maskAllTextInputs = meta.getBoolean(KEY_MASK_ALL_TEXT_INPUTS, true),
                    maskAllText = meta.getBoolean(KEY_MASK_ALL_TEXT, false),
                    maskAllImages = meta.getBoolean(KEY_MASK_ALL_IMAGES, false),
                )
            } catch (_: Throwable) {
                RatataManifestConfig()
            }
        }
    }
}
