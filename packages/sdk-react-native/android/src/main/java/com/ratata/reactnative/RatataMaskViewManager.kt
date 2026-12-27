package com.ratata.reactnative

import android.widget.FrameLayout
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.ViewGroupManager
import com.facebook.react.uimanager.annotations.ReactProp
import com.ratata.replay.core.MaskPolicyConfig

/**
 * Optional native `ViewGroupManager` for explicit native tagging via `R.id.ratata_mask_tag`.
 * Standard React Native `<RatataMask>` / `<RatataUnmask>` components primarily use Fabric-safe
 * `<View collapsable={false} nativeID="__ratata_mask__:...">`, and both mechanisms are honored
 * identically by [AndroidViewExtractor].
 */
class RatataMaskViewManager : ViewGroupManager<FrameLayout>() {
    companion object {
        const val REACT_CLASS = "RatataMaskView"
    }

    override fun getName(): String = REACT_CLASS

    override fun createViewInstance(reactContext: ThemedReactContext): FrameLayout {
        return FrameLayout(reactContext).apply {
            setTag(R.id.ratata_mask_tag, "${MaskPolicyConfig.DEFAULT_MASK_PREFIX}:explicit_mask")
        }
    }

    @ReactProp(name = "maskReason")
    fun setMaskReason(view: FrameLayout, reason: String?) {
        val suffix = reason?.takeIf { it.isNotBlank() } ?: "explicit_mask"
        view.setTag(R.id.ratata_mask_tag, "${MaskPolicyConfig.DEFAULT_MASK_PREFIX}:$suffix")
    }

    @ReactProp(name = "unmask", defaultBoolean = false)
    fun setUnmask(view: FrameLayout, unmask: Boolean) {
        if (unmask) {
            view.setTag(R.id.ratata_mask_tag, "${MaskPolicyConfig.DEFAULT_UNMASK_PREFIX}:explicit")
        } else {
            view.setTag(R.id.ratata_mask_tag, "${MaskPolicyConfig.DEFAULT_MASK_PREFIX}:explicit_mask")
        }
    }
}
