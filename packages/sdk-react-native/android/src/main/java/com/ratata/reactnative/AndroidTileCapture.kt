package com.ratata.reactnative

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PorterDuff
import android.view.View
import com.ratata.replay.core.DirtyTile
import com.ratata.replay.core.DirtyTileRedactor
import com.ratata.replay.core.MaskBox
import com.ratata.replay.core.RecordPayload
import com.ratata.replay.core.RtrpConstants
import com.ratata.replay.core.TileFormat
import kotlin.math.roundToInt

/**
 * Opt-in `capture_mode = 1` (`mobile_wireframe_tiles`) bounded dirty-tile capturer.
 *
 * Resource & Privacy Guarantees:
 * - Zero hardware video encoders, zero screen-projection APIs, zero per-frame bitmap allocations.
 * - Lazily allocates AT MOST ONE reusable offscreen tile surface (`<= 256 × 256` px) + `Canvas`
 *   + `IntArray` pixel buffer, reused across every frame and recycled on [release].
 * - Returns `null` (0 tiles) immediately on `WIN_FLAG_SECURE` windows without drawing any view.
 * - Runs [DirtyTileRedactor.redactPixels] on the pixel buffer strictly BEFORE [DirtyTileRedactor.encodePng].
 */
class AndroidTileCapture(
    private val maxTileSizePx: Int = DirtyTileRedactor.MAX_TILE_DIM_PX,
    private val scaleX100: Int = DEFAULT_SCALE_X100,
) {
    companion object {
        const val DEFAULT_SCALE_X100: Int = 50 // 0.5x logical dp scale
    }

    private val clampedMaxPx = maxTileSizePx.coerceIn(16, DirtyTileRedactor.MAX_TILE_DIM_PX)
    private var reusableBitmap: Bitmap? = null
    private var reusableCanvas: Canvas? = null
    private var reusablePixels: IntArray? = null
    private var bitmapAllocations: Int = 0

    /** Exposed for unit tests to prove zero per-frame bitmap churn across repeated captures. */
    val surfaceAllocationCount: Int get() = bitmapAllocations

    val isSurfaceAllocated: Boolean get() = reusableBitmap != null && !reusableBitmap!!.isRecycled

    @Synchronized
    private fun ensureReusableSurface(): Triple<Bitmap, Canvas, IntArray> {
        val existing = reusableBitmap
        if (existing != null && !existing.isRecycled && reusableCanvas != null && reusablePixels != null) {
            return Triple(existing, reusableCanvas!!, reusablePixels!!)
        }
        val bmp = Bitmap.createBitmap(clampedMaxPx, clampedMaxPx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val pixels = IntArray(clampedMaxPx * clampedMaxPx)
        reusableBitmap = bmp
        reusableCanvas = canvas
        reusablePixels = pixels
        bitmapAllocations++
        return Triple(bmp, canvas, pixels)
    }

    /**
     * Captures redacted PNG tiles for the requested logical [tileRectsDp] regions.
     *
     * Returns `null` immediately when `WIN_FLAG_SECURE` is set or no valid tiles can be produced.
     */
    @Synchronized
    fun captureDirtyTileFrame(
        rootView: View,
        winId: Long,
        winFlags: Int,
        density: Float,
        maskedBoxes: List<MaskBox>,
        tileRectsDp: List<DirtyTileRedactor.TileRectDp>,
        maskColorArgb: Int = DirtyTileRedactor.DEFAULT_MASK_COLOR_ARGB,
    ): RecordPayload.DirtyTileFrame? {
        // P0: Never capture a single pixel from a FLAG_SECURE window!
        if ((winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0) {
            return null
        }
        if (tileRectsDp.isEmpty() || !density.isFinite() || density <= 0f || scaleX100 <= 0) return null
        val scale = scaleX100.toFloat() / 100f
        val viewToTileScale = scale / density
        if (!viewToTileScale.isFinite() || viewToTileScale <= 0f) return null

        val (bmp, canvas, pixels) = ensureReusableSurface()
        val scaleD = scaleX100.toDouble() / 100.0
        val maxDimD = clampedMaxPx.toDouble()
        val maxTiles = minOf(tileRectsDp.size, RtrpConstants.MAX_TILES_PER_FRAME)
        val tiles = ArrayList<DirtyTile>(maxTiles)

        for (i in 0 until maxTiles) {
            val rect = tileRectsDp[i]
            if (rect.w <= 0 || rect.h <= 0) continue

            val tileW = (rect.w.toDouble() * scaleD).coerceIn(1.0, maxDimD).roundToInt()
            val tileH = (rect.h.toDouble() * scaleD).coerceIn(1.0, maxDimD).roundToInt()

            // Clear reusable offscreen surface and render only the clipped dirty tile region
            canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
            val saveCount = canvas.save()
            try {
                canvas.clipRect(0, 0, tileW, tileH)
                canvas.scale(viewToTileScale, viewToTileScale)
                canvas.translate(-rect.x * density, -rect.y * density)
                rootView.draw(canvas)
            } finally {
                canvas.restoreToCount(saveCount)
            }

            // Copy rendered pixels into reusable IntArray
            bmp.getPixels(pixels, 0, tileW, 0, 0, tileW, tileH)

            // Redact EVERY masked bounding box strictly BEFORE PNG encoding!
            val tile = DirtyTileRedactor.redactAndEncodeTile(
                winFlags = winFlags,
                pixelsArgb = pixels,
                tileRectDp = rect,
                widthPx = tileW,
                heightPx = tileH,
                maskedBoxes = maskedBoxes,
                scaleX100 = scaleX100,
                maskColorArgb = maskColorArgb,
            )
            if (tile != null) {
                tiles.add(tile)
            }
        }

        if (tiles.isEmpty()) return null
        return RecordPayload.DirtyTileFrame(
            winId = winId,
            fmt = TileFormat.PNG,
            scaleX100 = scaleX100,
            tiles = tiles,
        )
    }

    /** Recycles the single reusable tile surface (called on stop or `onTrimMemory`). */
    @Synchronized
    fun release() {
        val bmp = reusableBitmap
        reusableBitmap = null
        reusableCanvas = null
        reusablePixels = null
        if (bmp != null && !bmp.isRecycled) {
            bmp.recycle()
        }
    }
}
