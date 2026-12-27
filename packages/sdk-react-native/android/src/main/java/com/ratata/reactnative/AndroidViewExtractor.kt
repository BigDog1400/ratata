package com.ratata.reactnative

import android.app.Activity
import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.Gravity
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.webkit.WebView
import android.widget.AbsListView
import android.widget.Button
import android.widget.CheckBox
import android.widget.CompoundButton
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.RadioButton
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Switch
import android.widget.TextView
import com.ratata.replay.core.CapturedWindowMeta
import com.ratata.replay.core.MaskBox
import com.ratata.replay.core.MaskPolicyConfig
import com.ratata.replay.core.MaskReason
import com.ratata.replay.core.NodeKind
import com.ratata.replay.core.NodePool
import com.ratata.replay.core.Orientation
import com.ratata.replay.core.PooledNode
import com.ratata.replay.core.PrivacyMaskingEngine
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.ViewPrivacySignals
import com.ratata.replay.core.WireframeTreeDiffer
import com.ratata.replay.core.argbToRgba
import java.util.WeakHashMap
import kotlin.math.roundToInt

/**
 * Single-pass synchronous API 24+ Android view-hierarchy extractor into pre-allocated [NodePool].
 *
 * Hard Guarantees:
 * - Zero per-view `IntArray(2)` allocations (`locationBuf` reused across the entire walk).
 * - Uses `view.getLocationInWindow(locationBuf)` for `adjustPan` soft-keyboard alignment.
 * - Zero `contentDescription` reads/mutations (reads RN `view_tag_native_id`, `R.id.ratata_mask_tag`,
 *   or string `view.tag` fallback).
 * - Resolves Android `InputType` `TYPE_MASK_CLASS` AND `TYPE_MASK_VARIATION` together so
 *   `TYPE_NUMBER_VARIATION_PASSWORD` (`0x10`) never collides with `TYPE_TEXT_VARIATION_URI` (`0x10`).
 * - `FLAG_SECURE` windows emit 0 nodes immediately without touching any view.
 * - Enforces `<= 4 ms` walk budget (checked every 16 visited nodes via injectable [nanoClock]),
 *   max 512 (256 low-RAM) nodes, max depth 32.
 * - Fail-closed: any per-view [Throwable] emits `NodeKind.MASKED` (`MaskReason.FAIL_CLOSED_ERROR`,
 *   `text = null`) and skips that view's subtree without crashing.
 */
class AndroidViewExtractor(
    private val nanoClock: () -> Long = System::nanoTime,
    private val viewInspectorHook: ((View) -> Unit)? = null,
) {
    data class ExtractionResult(
        val windows: List<CapturedWindowMeta>,
        val maskedBoxes: List<MaskBox>,
        val viewportW: Int,
        val viewportH: Int,
        val densityX100: Int,
        val orientation: Orientation,
        val budgetExceeded: Boolean,
        val elapsedNs: Long,
        val visitedNodes: Int,
        val treeTruncated: Boolean = false,
        val failClosedBoundsMissing: Boolean = false,
    ) {
        val tilesUnsafeToCapture: Boolean
            get() = treeTruncated || failClosedBoundsMissing
    }

    companion object {
        private val SENSITIVE_AUTOFILL_HINTS = setOf(
            "password",
            "newpassword",
            "creditcardnumber",
            "creditcardexpirationdate",
            "creditcardexpirationmonth",
            "creditcardexpirationyear",
            "creditcardexpirationday",
            "creditcardsecuritycode",
            "smsotpcode",
            "emailaddress",
            "phone",
            "phonenumber",
            "phonecountrycode",
            "phonenational",
            "phonenumberdevice",
            "postaladdress",
            "postalcode",
            "name",
            "personname",
            "persongivenname",
            "personfamilyname",
            "username",
            "newusername",
            "birthdatefull",
            "birthdateday",
            "birthdatemonth",
            "birthdateyear",
            "ssn",
            "2faappotpcode",
        )

        /**
         * Disambiguates Android `InputType` class + variation bitmasks so
         * `TYPE_NUMBER_VARIATION_PASSWORD` (`0x10`) is NEVER confused with `TYPE_TEXT_VARIATION_URI` (`0x10`).
         */
        fun isPasswordInputType(inputType: Int, hasPasswordTransformation: Boolean): Boolean {
            if (hasPasswordTransformation) return true
            val inputClass = inputType and InputType.TYPE_MASK_CLASS
            val variation = inputType and InputType.TYPE_MASK_VARIATION
            return when (inputClass) {
                InputType.TYPE_CLASS_TEXT ->
                    variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                        variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
                        variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
                InputType.TYPE_CLASS_NUMBER ->
                    variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
                else -> false
            }
        }

        fun isSensitiveInputType(inputType: Int, autofillHints: Array<String>?): Boolean {
            val inputClass = inputType and InputType.TYPE_MASK_CLASS
            val variation = inputType and InputType.TYPE_MASK_VARIATION
            if (inputClass == InputType.TYPE_CLASS_PHONE) return true
            if (inputClass == InputType.TYPE_CLASS_TEXT) {
                when (variation) {
                    InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS,
                    InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS,
                    InputType.TYPE_TEXT_VARIATION_PERSON_NAME,
                    InputType.TYPE_TEXT_VARIATION_POSTAL_ADDRESS,
                    -> return true
                }
            }
            if (autofillHints != null) {
                for (hint in autofillHints) {
                    val norm = hint.lowercase().trim()
                    if (norm in SENSITIVE_AUTOFILL_HINTS ||
                        norm.contains("password") ||
                        norm.contains("credit") ||
                        norm.contains("cvv") ||
                        norm.contains("otp") ||
                        norm.contains("ssn") ||
                        norm.contains("secret") ||
                        norm.contains("token")
                    ) {
                        return true
                    }
                }
            }
            return false
        }
    }

    // Reused pre-allocated location buffer — zero per-view IntArray allocations!
    private val locationBuf = IntArray(2)

    // Weakly-keyed stable View -> nodeId registry (zero View memory retention)
    private val viewIds = WeakHashMap<View, Long>()
    private var nextNodeId: Long = 1L

    // Cached dynamic lookup of com.facebook.react.R.id.view_tag_native_id
    private var cachedNativeIdPkg: String? = null
    private var cachedNativeIdResId: Int = 0

    fun resetIds() {
        viewIds.clear()
        nextNodeId = 1L
    }

    fun isWindowSecure(window: Window?): Boolean {
        if (window == null) return false
        return try {
            (window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0
        } catch (_: Throwable) {
            // Fail closed on unexpected window inspection errors
            true
        }
    }

    /**
     * Extracts the active [Activity]'s decor view hierarchy into [pool].
     */
    fun extractActivity(
        activity: Activity,
        pool: NodePool,
        policy: MaskPolicyConfig = MaskPolicyConfig(),
        maxNodes: Int = WireframeTreeDiffer.DEFAULT_MAX_NODES,
        maxDepth: Int = WireframeTreeDiffer.DEFAULT_MAX_DEPTH,
        maxWalkBudgetNs: Long = WireframeTreeDiffer.DEFAULT_MAX_WALK_BUDGET_NS,
        startNs: Long = nanoClock(),
    ): ExtractionResult {
        val window = activity.window
        val secure = isWindowSecure(window)
        val decorView = window?.decorView
        return extractRootView(
            context = activity,
            rootView = decorView,
            windowSecure = secure,
            winId = 1L,
            isFocused = activity.hasWindowFocus(),
            pool = pool,
            policy = policy,
            maxNodes = maxNodes,
            maxDepth = maxDepth,
            maxWalkBudgetNs = maxWalkBudgetNs,
            startNs = startNs,
        )
    }

    /**
     * Extracts an arbitrary root [View] into [pool].
     */
    fun extractRootView(
        context: Context,
        rootView: View?,
        windowSecure: Boolean,
        winId: Long = 1L,
        isDialog: Boolean = false,
        isFocused: Boolean = true,
        dimAlpha: Int = 0,
        pool: NodePool,
        policy: MaskPolicyConfig = MaskPolicyConfig(),
        maxNodes: Int = WireframeTreeDiffer.DEFAULT_MAX_NODES,
        maxDepth: Int = WireframeTreeDiffer.DEFAULT_MAX_DEPTH,
        maxWalkBudgetNs: Long = WireframeTreeDiffer.DEFAULT_MAX_WALK_BUDGET_NS,
        startNs: Long = nanoClock(),
    ): ExtractionResult {
        val dm = context.resources.displayMetrics
        val density = dm.density.let { if (it.isFinite() && it > 0f) it else 1f }
        val fontScale = context.resources.configuration.fontScale.let { if (it.isFinite() && it > 0f) it else 1f }
        val scaledDensity = (density * fontScale).let { if (it.isFinite() && it > 0f) it else density }
        val densityX100 = (density * 100f).roundToInt().coerceIn(50, 1000)

        val rootWpx = rootView?.width?.takeIf { it > 0 } ?: dm.widthPixels.coerceAtLeast(1)
        val rootHpx = rootView?.height?.takeIf { it > 0 } ?: dm.heightPixels.coerceAtLeast(1)
        val viewportW = (rootWpx / density).roundToInt().coerceIn(1, 0xFFFF)
        val viewportH = (rootHpx / density).roundToInt().coerceIn(1, 0xFFFF)
        val orientation = resolveOrientation(context, viewportW, viewportH)

        var winFlags = 0
        if (isDialog) winFlags = winFlags or RtrpConstants.WIN_FLAG_DIALOG
        if (windowSecure) winFlags = winFlags or RtrpConstants.WIN_FLAG_SECURE
        if (dimAlpha > 0) winFlags = winFlags or RtrpConstants.WIN_FLAG_HAS_DIM_BACKDROP
        if (isFocused) winFlags = winFlags or RtrpConstants.WIN_FLAG_FOCUSED

        pool.beginFrame(maxNodes)

        // P0: FLAG_SECURE window -> strictly 0 nodes, never inspect any view!
        if (windowSecure || rootView == null) {
            val meta = CapturedWindowMeta(
                winId = winId,
                winFlags = winFlags,
                x = 0,
                y = 0,
                w = viewportW.toLong(),
                h = viewportH.toLong(),
                dimAlpha = dimAlpha.coerceIn(0, 255),
                nodeStart = 0,
                nodeCount = 0,
            )
            return ExtractionResult(
                windows = listOf(meta),
                maskedBoxes = emptyList(),
                viewportW = viewportW,
                viewportH = viewportH,
                densityX100 = densityX100,
                orientation = orientation,
                budgetExceeded = false,
                elapsedNs = nanoClock() - startNs,
                visitedNodes = 0,
            )
        }

        val nativeIdResId = resolveNativeIdResourceId(context)
        val maskedBoxes = ArrayList<MaskBox>()
        val state = WalkState(
            startNs = startNs,
            budgetNs = maxWalkBudgetNs,
            maxDepth = maxDepth,
            viewportW = viewportW,
            viewportH = viewportH,
            density = density,
            scaledDensity = scaledDensity,
            nativeIdResId = nativeIdResId,
            policy = policy,
            pool = pool,
            maskedBoxes = maskedBoxes,
        )

        walkView(
            view = rootView,
            parentId = 0L,
            depth = 0,
            ancestorMasked = false,
            ancestorMaskReason = null,
            ancestorExplicitUnmask = false,
            state = state,
        )

        val elapsedNs = nanoClock() - startNs
        if (state.budgetExceeded) {
            pool.abortFrame()
            return ExtractionResult(
                windows = emptyList(),
                maskedBoxes = emptyList(),
                viewportW = viewportW,
                viewportH = viewportH,
                densityX100 = densityX100,
                orientation = orientation,
                budgetExceeded = true,
                elapsedNs = elapsedNs,
                visitedNodes = state.visited,
                treeTruncated = state.treeTruncated,
                failClosedBoundsMissing = state.failClosedBoundsMissing,
            )
        }

        val winMeta = CapturedWindowMeta(
            winId = winId,
            winFlags = winFlags,
            x = 0,
            y = 0,
            w = viewportW.toLong(),
            h = viewportH.toLong(),
            dimAlpha = dimAlpha.coerceIn(0, 255),
            nodeStart = 0,
            nodeCount = pool.activeCount,
        )
        return ExtractionResult(
            windows = listOf(winMeta),
            maskedBoxes = maskedBoxes,
            viewportW = viewportW,
            viewportH = viewportH,
            densityX100 = densityX100,
            orientation = orientation,
            budgetExceeded = false,
            elapsedNs = elapsedNs,
            visitedNodes = state.visited,
            treeTruncated = state.treeTruncated,
            failClosedBoundsMissing = state.failClosedBoundsMissing,
        )
    }

    private class WalkState(
        val startNs: Long,
        val budgetNs: Long,
        val maxDepth: Int,
        val viewportW: Int,
        val viewportH: Int,
        val density: Float,
        val scaledDensity: Float,
        val nativeIdResId: Int,
        val policy: MaskPolicyConfig,
        val pool: NodePool,
        val maskedBoxes: MutableList<MaskBox>,
        var visited: Int = 0,
        var budgetExceeded: Boolean = false,
        var treeTruncated: Boolean = false,
        var failClosedBoundsMissing: Boolean = false,
    )

    private fun walkView(
        view: View,
        parentId: Long,
        depth: Int,
        ancestorMasked: Boolean,
        ancestorMaskReason: MaskReason?,
        ancestorExplicitUnmask: Boolean,
        state: WalkState,
    ) {
        if (state.budgetExceeded) return
        if (depth > state.maxDepth) {
            state.treeTruncated = true
            return
        }

        state.visited++
        if ((state.visited and 15) == 0) {
            if ((nanoClock() - state.startNs) >= state.budgetNs) {
                state.budgetExceeded = true
                return
            }
        }

        // Skip GONE views (not laid out / not visible)
        val visibility = try {
            view.visibility
        } catch (_: Throwable) {
            emitFailClosedNode(view, parentId, state)
            return
        }
        if (visibility == View.GONE) return

        val slot = state.pool.acquireSlot()
        if (slot == null) {
            state.treeTruncated = true
            return
        }
        val nodeId = stableNodeId(view)
        val boxesBeforeSlot = state.maskedBoxes.size

        var propagateMask = ancestorMasked
        var propagateReason = ancestorMaskReason
        var propagateUnmask = ancestorExplicitUnmask
        var skipChildren = false

        try {
            viewInspectorHook?.invoke(view)

            // Use getLocationInWindow for adjustPan soft-keyboard alignment!
            view.getLocationInWindow(locationBuf)
            val xDp = (locationBuf[0] / state.density).roundToInt()
            val yDp = (locationBuf[1] / state.density).roundToInt()
            val wDp = (view.width / state.density).roundToInt().coerceAtLeast(0).toLong()
            val hDp = (view.height / state.density).roundToInt().coerceAtLeast(0).toLong()

            val kind = classifyViewKind(view)
            val isWebViewOrMedia = (kind == NodeKind.WEB_VIEW || kind == NodeKind.MEDIA_SURFACE)
            val isImage = (kind == NodeKind.IMAGE)
            val isTextInput = view is EditText
            val textView = view as? TextView
            val isPassword = textView != null && isPasswordInputType(
                inputType = textView.inputType,
                hasPasswordTransformation = textView.transformationMethod is PasswordTransformationMethod,
            )
            val autofillHints = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                view.autofillHints
            } else {
                null
            }
            val isSensitive = isSensitiveInputType(textView?.inputType ?: 0, autofillHints)

            val nativeIdTag = readMaskOrNativeIdTag(view, state.nativeIdResId, state.policy)
            val mayCarryText = textView != null

            // Check structural / P0 / ancestor / explicit-mask BEFORE reading textView.text
            // so secret password characters are NEVER even copied onto the heap!
            val preSignals = ViewPrivacySignals(
                isPasswordInput = isPassword,
                isSensitiveInput = isSensitive,
                isTextInput = isTextInput,
                isWebViewOrMedia = isWebViewOrMedia,
                isImage = isImage,
                hasText = mayCarryText,
                rawText = null,
                nativeIdTag = nativeIdTag,
                ancestorMasked = ancestorMasked,
                ancestorMaskReason = ancestorMaskReason,
                ancestorExplicitUnmask = ancestorExplicitUnmask,
            )
            val preDecision = PrivacyMaskingEngine.evaluate(preSignals, state.policy)

            val decision = if (preDecision.masked || !mayCarryText) {
                preDecision
            } else {
                val rawTextStr = textView?.text?.toString()?.takeIf { it.isNotEmpty() }
                if (rawTextStr == null) {
                    preDecision
                } else {
                    PrivacyMaskingEngine.evaluate(
                        preSignals.copy(rawText = rawTextStr),
                        state.policy,
                    )
                }
            }

            slot.nodeId = nodeId
            slot.parentId = parentId
            slot.kind = kind
            slot.visible = (visibility == View.VISIBLE)
            slot.masked = decision.masked
            slot.clipped = (view is ViewGroup && view.clipChildren)
            slot.clickable = view.isClickable
            slot.focused = view.isFocused
            slot.checked = (view as? CompoundButton)?.isChecked ?: false
            slot.disabled = !view.isEnabled
            slot.x = xDp
            slot.y = yDp
            slot.w = wDp
            slot.h = hDp

            // Background & border/radius styling
            extractVisualStyles(view, slot, state.density)

            // Foreground text color + non-masked text
            if (textView != null) {
                slot.hasFg = true
                slot.fgRgba = argbToRgba(textView.currentTextColor)
                if (!decision.masked && !decision.sanitizedText.isNullOrEmpty()) {
                    slot.hasText = true
                    slot.textValue = decision.sanitizedText
                    slot.textFontSp = (textView.textSize / state.scaledDensity).roundToInt().coerceIn(1, 255)
                    slot.textStyle = extractTextStyle(textView)
                }
            }

            // Scroll offsets (NEVER emit on masked nodes to prevent password-length side-channels)
            if (!decision.masked && (view.scrollX != 0 || view.scrollY != 0 || kind == NodeKind.SCROLL)) {
                slot.hasScroll = true
                slot.scrollX = (view.scrollX / state.density).roundToInt()
                slot.scrollY = (view.scrollY / state.density).roundToInt()
            }

            // Opacity < 1
            val alpha = view.alpha
            if (alpha < 0.996f) {
                slot.hasOpacity = true
                slot.opacity = (alpha * 255f).roundToInt().coerceIn(0, 255)
            }

            // Non-sensitive test/native ID
            if (!decision.cleanedTestId.isNullOrEmpty()) {
                slot.hasTestId = true
                slot.testIdValue = decision.cleanedTestId
            }

            // Mask reason & mask region box
            if (decision.masked) {
                slot.hasText = false
                slot.textValue = null
                slot.hasScroll = false
                slot.scrollX = 0
                slot.scrollY = 0
                val reason = decision.maskReason ?: MaskReason.EXPLICIT_MASK
                slot.hasMaskReason = true
                slot.maskReason = reason
                state.maskedBoxes.add(MaskBox(xDp, yDp, wDp, hDp, reason))
            }

            propagateMask = decision.propagateMaskToChildren
            propagateReason = decision.propagateMaskReason
            propagateUnmask = decision.propagateExplicitUnmask
            skipChildren = isWebViewOrMedia
        } catch (_: Throwable) {
            // Fail-closed: emit solid MASKED node and skip subtree
            truncateMaskedBoxes(state.maskedBoxes, boxesBeforeSlot)
            populateFailClosedSlot(slot, nodeId, parentId, view, state)
            return
        }

        if (!skipChildren && view is ViewGroup) {
            val slotPoolEnd = state.pool.activeCount
            val childCount = try {
                view.childCount
            } catch (_: Throwable) {
                state.pool.truncateTo(slotPoolEnd)
                truncateMaskedBoxes(state.maskedBoxes, boxesBeforeSlot)
                populateFailClosedSlot(slot, nodeId, parentId, view, state)
                return
            }
            if (depth >= state.maxDepth) {
                if (childCount > 0) {
                    state.treeTruncated = true
                }
                return
            }
            for (i in 0 until childCount) {
                if (state.budgetExceeded) return
                val child = try {
                    view.getChildAt(i)
                } catch (_: Throwable) {
                    state.pool.truncateTo(slotPoolEnd)
                    truncateMaskedBoxes(state.maskedBoxes, boxesBeforeSlot)
                    populateFailClosedSlot(slot, nodeId, parentId, view, state)
                    return
                } ?: continue
                walkView(
                    view = child,
                    parentId = nodeId,
                    depth = depth + 1,
                    ancestorMasked = propagateMask,
                    ancestorMaskReason = propagateReason,
                    ancestorExplicitUnmask = propagateUnmask,
                    state = state,
                )
            }
        }
    }

    private fun truncateMaskedBoxes(boxes: MutableList<MaskBox>, targetSize: Int) {
        while (boxes.size > targetSize) {
            boxes.removeAt(boxes.size - 1)
        }
    }

    private fun emitFailClosedNode(view: View, parentId: Long, state: WalkState) {
        val slot = state.pool.acquireSlot()
        if (slot == null) {
            state.treeTruncated = true
            state.failClosedBoundsMissing = true
            if (state.viewportW > 0 && state.viewportH > 0) {
                state.maskedBoxes.add(
                    MaskBox(0, 0, state.viewportW.toLong(), state.viewportH.toLong(), MaskReason.FAIL_CLOSED_ERROR),
                )
            }
            return
        }
        val nodeId = stableNodeId(view)
        populateFailClosedSlot(slot, nodeId, parentId, view, state)
    }

    private fun populateFailClosedSlot(
        slot: PooledNode,
        nodeId: Long,
        parentId: Long,
        view: View,
        state: WalkState,
    ) {
        slot.reset()
        slot.nodeId = nodeId
        slot.parentId = parentId
        slot.kind = NodeKind.MASKED
        slot.visible = true
        slot.masked = true
        slot.hasText = false
        slot.textValue = null
        slot.hasMaskReason = true
        slot.maskReason = MaskReason.FAIL_CLOSED_ERROR
        var boundsResolved = false
        try {
            view.getLocationInWindow(locationBuf)
            slot.x = (locationBuf[0] / state.density).roundToInt()
            slot.y = (locationBuf[1] / state.density).roundToInt()
            slot.w = (view.width / state.density).roundToInt().coerceAtLeast(0).toLong()
            slot.h = (view.height / state.density).roundToInt().coerceAtLeast(0).toLong()
            boundsResolved = true
        } catch (_: Throwable) {
            slot.x = 0
            slot.y = 0
            slot.w = 0L
            slot.h = 0L
        }
        if (boundsResolved) {
            state.maskedBoxes.add(MaskBox(slot.x, slot.y, slot.w, slot.h, MaskReason.FAIL_CLOSED_ERROR))
        } else {
            state.failClosedBoundsMissing = true
            if (state.viewportW > 0 && state.viewportH > 0) {
                state.maskedBoxes.add(
                    MaskBox(0, 0, state.viewportW.toLong(), state.viewportH.toLong(), MaskReason.FAIL_CLOSED_ERROR),
                )
            }
        }
    }

    private fun stableNodeId(view: View): Long {
        val existing = viewIds[view]
        if (existing != null) return existing
        val id = nextNodeId++
        viewIds[view] = id
        return id
    }

    private fun resolveNativeIdResourceId(context: Context): Int {
        val pkg = context.packageName
        if (cachedNativeIdPkg == pkg) return cachedNativeIdResId
        cachedNativeIdPkg = pkg
        cachedNativeIdResId = try {
            context.resources.getIdentifier("view_tag_native_id", "id", pkg)
        } catch (_: Throwable) {
            0
        }
        return cachedNativeIdResId
    }

    /**
     * Reads mask/unmask/nativeID tag strictly from:
     * 1. `R.id.ratata_mask_tag` (library-local tag)
     * 2. React Native `view_tag_native_id` tag (resolved dynamically)
     * 3. String `view.tag` fallback
     * ZERO `contentDescription` access!
     */
    private fun readMaskOrNativeIdTag(view: View, rnNativeIdRes: Int, policy: MaskPolicyConfig): String? {
        val localTag = view.getTag(R.id.ratata_mask_tag) as? String
        if (!localTag.isNullOrEmpty()) return localTag

        if (rnNativeIdRes != 0) {
            val rnTag = view.getTag(rnNativeIdRes) as? String
            if (!rnTag.isNullOrEmpty()) return rnTag
        }

        val fallback = view.tag as? String
        if (!fallback.isNullOrEmpty() && PrivacyMaskingEngine.isDirectiveTag(fallback, policy)) {
            return fallback
        }
        return null
    }

    private fun classifyViewKind(view: View): NodeKind {
        val simpleName = view.javaClass.simpleName
        return when {
            view is WebView || simpleName.contains("WebView") -> NodeKind.WEB_VIEW
            view is SurfaceView || view is TextureView ||
                simpleName.contains("SurfaceView") || simpleName.contains("TextureView") || simpleName.contains("VideoView") ->
                NodeKind.MEDIA_SURFACE
            view is EditText -> NodeKind.INPUT
            view is Switch || simpleName.contains("Switch") -> NodeKind.SWITCH
            view is CheckBox || view is RadioButton || view is CompoundButton -> NodeKind.CHECK_RADIO
            view is SeekBar -> NodeKind.SLIDER
            view is Button || view is ImageButton -> NodeKind.BUTTON
            view is ImageView -> NodeKind.IMAGE
            view is TextView -> NodeKind.TEXT
            view is ScrollView || view is HorizontalScrollView || view is AbsListView ||
                simpleName.contains("RecyclerView") || simpleName.contains("ScrollView") -> NodeKind.SCROLL
            else -> NodeKind.CONTAINER
        }
    }

    private fun extractVisualStyles(view: View, slot: PooledNode, density: Float) {
        val bg = view.background ?: return
        when (bg) {
            is ColorDrawable -> {
                val color = bg.color
                if ((color ushr 24) != 0) {
                    slot.hasBg = true
                    slot.bgRgba = argbToRgba(color)
                }
            }
            is GradientDrawable -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    val csl = bg.color
                    if (csl != null) {
                        val color = csl.defaultColor
                        if ((color ushr 24) != 0) {
                            slot.hasBg = true
                            slot.bgRgba = argbToRgba(color)
                        }
                    }
                    val radiusPx = bg.cornerRadius
                    if (radiusPx > 0f) {
                        slot.hasRadius = true
                        slot.radiusDp = (radiusPx / density).roundToInt().coerceIn(0, 255)
                    }
                }
            }
        }
    }

    private fun extractTextStyle(tv: TextView): Int {
        val align = when (tv.gravity and Gravity.HORIZONTAL_GRAVITY_MASK) {
            Gravity.CENTER_HORIZONTAL -> RtrpConstants.TEXT_ALIGN_CENTER
            Gravity.RIGHT, Gravity.END -> RtrpConstants.TEXT_ALIGN_END
            else -> RtrpConstants.TEXT_ALIGN_START
        }
        var style = align and 0x03
        val tf = tv.typeface
        if (tf != null) {
            if ((tf.style and Typeface.BOLD) != 0) style = style or RtrpConstants.TEXT_STYLE_BOLD
            if ((tf.style and Typeface.ITALIC) != 0) style = style or RtrpConstants.TEXT_STYLE_ITALIC
        }
        return style
    }

    private fun resolveOrientation(context: Context, wDp: Int, hDp: Int): Orientation {
        return try {
            val cfg = context.resources.configuration.orientation
            if (cfg == android.content.res.Configuration.ORIENTATION_LANDSCAPE) {
                Orientation.LANDSCAPE_LEFT
            } else {
                Orientation.PORTRAIT
            }
        } catch (_: Throwable) {
            if (wDp > hDp) Orientation.LANDSCAPE_LEFT else Orientation.PORTRAIT
        }
    }
}
