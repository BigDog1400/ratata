package com.ratata.replay.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File
import java.security.MessageDigest

class GoldenVectorTest {

    private fun locateVectorsDir(): File {
        var dir = File(System.getProperty("user.dir")).canonicalFile
        repeat(8) {
            val candidate = File(dir, "spec/rtrp-vectors")
            if (File(candidate, "manifest.json").isFile) {
                return candidate
            }
            dir = dir.parentFile ?: return@repeat
        }
        throw IllegalStateException("Unable to locate spec/rtrp-vectors/manifest.json from ${System.getProperty("user.dir")}")
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return RtrpHex.bytesToHex(digest)
    }

    @Test
    fun `manifest contains all 20 canonical vectors`() {
        val dir = locateVectorsDir()
        val manifest = JSONObject(File(dir, "manifest.json").readText(Charsets.UTF_8))
        val valid = manifest.getJSONArray("valid")
        val invalid = manifest.getJSONArray("invalid")
        assertEquals(6, valid.length(), "expected 6 valid vectors")
        assertEquals(14, invalid.length(), "expected 14 invalid vectors")
    }

    @Test
    fun `all 6 valid golden vectors decode with exact AST, SHA-256, privacy, and deterministic wire parity`() {
        val dir = locateVectorsDir()
        val manifest = JSONObject(File(dir, "manifest.json").readText(Charsets.UTF_8))
        val validArr = manifest.getJSONArray("valid")

        for (i in 0 until validArr.length()) {
            val entry = validArr.getJSONObject(i)
            val name = entry.getString("name")
            val rtrpFile = File(dir, entry.getString("file"))
            val expectedFile = File(dir, entry.getString("expected_json"))

            val wireBytes = rtrpFile.readBytes()
            assertEquals(entry.getInt("file_bytes"), wireBytes.size, "$name file_bytes")
            assertEquals(entry.getString("file_sha256"), sha256Hex(wireBytes), "$name file_sha256")

            // Decode detailed
            val detailed = RtrpCodec.decodeChunkDetailed(wireBytes)
            assertEquals(entry.getInt("uncompressed_len"), detailed.wireHeader.uncompressedLen, "$name uncompressed_len")
            assertEquals(entry.getInt("compressed_len"), detailed.wireHeader.compressedLen, "$name compressed_len")
            assertEquals(
                entry.getString("uncompressed_payload_sha256"),
                sha256Hex(detailed.rawPayload),
                "$name uncompressed_payload_sha256",
            )
            assertEquals(entry.getString("compression"), detailed.chunk.header.compression.wireName, "$name compression")
            assertEquals(entry.getString("capture_mode"), detailed.chunk.header.captureMode.wireName, "$name capture_mode")
            assertEquals(entry.getBoolean("has_crc32"), detailed.chunk.header.hasCrc32, "$name has_crc32")

            // Compare AST field-by-field against expected JSON
            val expectedJson = JSONObject(expectedFile.readText(Charsets.UTF_8))
            val actualJson = chunkToJson(detailed.chunk)
            assertJsonEquals(expectedJson, actualJson, name)

            // Verify privacy invariants pass
            val privacyRes = RtrpPrivacyVerifier.verifyWirePrivacy(wireBytes)
            assertTrue(privacyRes.ok, "$name privacy violations: ${privacyRes.violations}")

            // Re-encode and decode roundtrip
            val reEncoded = RtrpCodec.encodeChunk(detailed.chunk)
            val roundtripDetailed = RtrpCodec.decodeChunkDetailed(reEncoded)
            assertEquals(detailed.chunk, roundtripDetailed.chunk, "$name roundtrip AST equality")
            assertEquals(
                entry.getString("uncompressed_payload_sha256"),
                sha256Hex(roundtripDetailed.rawPayload),
                "$name roundtrip raw payload SHA-256",
            )

            // Deterministic wire byte check for deterministic vectors
            if (entry.getBoolean("deterministic_wire_bytes")) {
                assertArrayEquals(wireBytes, reEncoded, "$name deterministic wire bytes mismatch")
                assertEquals(entry.getString("file_sha256"), sha256Hex(reEncoded), "$name deterministic SHA-256")
            }
        }
    }

    @Test
    fun `all 14 invalid golden vectors fail with exact canonical RTRP error code`() {
        val dir = locateVectorsDir()
        val manifest = JSONObject(File(dir, "manifest.json").readText(Charsets.UTF_8))
        val invalidArr = manifest.getJSONArray("invalid")

        for (i in 0 until invalidArr.length()) {
            val entry = invalidArr.getJSONObject(i)
            val name = entry.getString("name")
            val rtrpFile = File(dir, entry.getString("file"))
            val expectedCode = entry.getString("expected_error")

            val wireBytes = rtrpFile.readBytes()
            assertEquals(entry.getInt("file_bytes"), wireBytes.size, "$name file_bytes")
            assertEquals(entry.getString("file_sha256"), sha256Hex(wireBytes), "$name file_sha256")

            val ex = assertThrows(RtrpException::class.java, {
                RtrpCodec.decodeChunk(wireBytes)
            }, "$name must throw RtrpException($expectedCode)")
            assertEquals(expectedCode, ex.code, "$name error code mismatch (message=${ex.message})")
        }
    }

    @Test
    fun `decodeStream parses concatenated valid golden vectors`() {
        val dir = locateVectorsDir()
        val manifest = JSONObject(File(dir, "manifest.json").readText(Charsets.UTF_8))
        val validArr = manifest.getJSONArray("valid")
        val allBytes = java.io.ByteArrayOutputStream()
        val expectedChunks = ArrayList<RtrpChunk>()

        for (i in 0 until validArr.length()) {
            val entry = validArr.getJSONObject(i)
            val bytes = File(dir, entry.getString("file")).readBytes()
            allBytes.write(bytes)
            expectedChunks.add(RtrpCodec.decodeChunk(bytes))
        }

        val decoded = RtrpCodec.decodeStream(allBytes.toByteArray())
        assertEquals(expectedChunks.size, decoded.size)
        for (i in expectedChunks.indices) {
            assertEquals(expectedChunks[i], decoded[i], "stream chunk $i mismatch")
        }
    }

    private fun chunkToJson(chunk: RtrpChunk): JSONObject {
        val h = chunk.header
        val headerObj = JSONObject().apply {
            put("compression", h.compression.wireName)
            put("capture_mode", h.captureMode.wireName)
            put("has_crc32", h.hasCrc32)
            put("is_final", h.isFinal)
            put("has_full_snapshot", h.hasFullSnapshot)
            put("session_id", h.sessionId)
            put("window_id", h.windowId)
            put("chunk_seq", h.chunkSeq)
            put("base_ts_ms", h.baseTsMs)
            put("end_ts_ms", h.endTsMs)
            put("platform", h.platform.wireName)
            put("viewport_w", h.viewportW)
            put("viewport_h", h.viewportH)
            put("density_x100", h.densityX100)
            put("orientation", h.orientation.wireName)
            put("sdk_ver", h.sdkVer)
            put("extensions", RtrpHex.bytesToHex(h.extensions))
        }

        val payloadObj = JSONObject()
        when (val p = chunk.payload) {
            is RtrpPayload.WebNdjson -> {
                payloadObj.put("kind", "web_rrweb_ndjson")
                val arr = JSONArray()
                for (line in p.lines) arr.put(line)
                payloadObj.put("data", arr)
            }
            is RtrpPayload.Mobile -> {
                payloadObj.put("kind", "mobile")
                val arr = JSONArray()
                for (rec in p.records) {
                    val recObj = JSONObject()
                    recObj.put("delta_ts_ms", rec.deltaTsMs)
                    recObj.put("payload", recordPayloadToJson(rec.payload))
                    arr.put(recObj)
                }
                payloadObj.put("data", arr)
            }
        }

        return JSONObject().apply {
            put("header", headerObj)
            put("payload", payloadObj)
        }
    }

    private fun wireframeNodeToJson(n: WireframeNode): JSONObject = JSONObject().apply {
        put("node_id", n.nodeId)
        put("parent_id", n.parentId)
        put("kind", n.kind.wireName)
        put("visible", n.visible)
        put("masked", n.masked)
        put("clipped", n.clipped)
        put("clickable", n.clickable)
        put("focused", n.focused)
        put("checked", n.checked)
        put("disabled", n.disabled)
        put("x", n.x)
        put("y", n.y)
        put("w", n.w)
        put("h", n.h)
        n.bgRgba?.let { put("bg_rgba", it) }
        n.fgRgba?.let { put("fg_rgba", it) }
        n.border?.let { b ->
            put("border", JSONObject().put("rgba", b.rgba).put("width_dp", b.widthDp))
        }
        n.radiusDp?.let { put("radius_dp", it) }
        n.opacity?.let { put("opacity", it) }
        n.text?.let { t ->
            put("text", JSONObject().put("text_sid", t.textSid).put("font_sp", t.fontSp).put("style", t.style))
        }
        n.scroll?.let { s ->
            put("scroll", JSONObject().put("x", s.x).put("y", s.y))
        }
        n.testIdSid?.let { put("test_id_sid", it) }
        n.maskReason?.let { put("mask_reason", it.wireName) }
    }

    private fun nodeUpdateToJson(u: NodeUpdate): JSONObject = JSONObject().apply {
        put("node_id", u.nodeId)
        u.parentId?.let { put("parent_id", it) }
        u.kind?.let { put("kind", it.wireName) }
        u.flags?.let { put("flags", it) }
        u.pos?.let { put("pos", JSONArray().put(it.first).put(it.second)) }
        u.size?.let { put("size", JSONArray().put(it.first).put(it.second)) }
        u.bgRgba?.let { put("bg_rgba", it) }
        u.fgRgba?.let { put("fg_rgba", it) }
        u.border?.let { b ->
            put("border", JSONObject().put("rgba", b.rgba).put("width_dp", b.widthDp))
        }
        u.radiusDp?.let { put("radius_dp", it) }
        u.opacity?.let { put("opacity", it) }
        u.text?.let { t ->
            put("text", JSONObject().put("text_sid", t.textSid).put("font_sp", t.fontSp).put("style", t.style))
        }
        u.scroll?.let { s ->
            put("scroll", JSONObject().put("x", s.x).put("y", s.y))
        }
        u.testIdSid?.let { put("test_id_sid", it) }
        u.maskReason?.let { put("mask_reason", it.wireName) }
    }

    private fun recordPayloadToJson(p: RecordPayload): JSONObject = when (p) {
        is RecordPayload.SessionMeta -> JSONObject().apply {
            put("type", "session_meta")
            put("os_ver_sid", p.osVerSid)
            put("device_model_sid", p.deviceModelSid)
            put("app_ver_sid", p.appVerSid)
            put("total_ram_mb", p.totalRamMb)
            put("device_flags", p.deviceFlags)
            put("mask_policy", p.maskPolicy)
            put("clock_skew_hint_ms", p.clockSkewHintMs)
        }
        is RecordPayload.Keyframe -> JSONObject().apply {
            put("type", "keyframe")
            val wins = JSONArray()
            for (w in p.windows) {
                val wObj = JSONObject().apply {
                    put("win_id", w.winId)
                    put("win_flags", w.winFlags)
                    put("x", w.x)
                    put("y", w.y)
                    put("w", w.w)
                    put("h", w.h)
                    put("dim_alpha", w.dimAlpha)
                    val nodes = JSONArray()
                    for (n in w.nodes) nodes.put(wireframeNodeToJson(n))
                    put("nodes", nodes)
                }
                wins.put(wObj)
            }
            put("windows", wins)
        }
        is RecordPayload.DeltaFrame -> JSONObject().apply {
            put("type", "delta_frame")
            put("win_id", p.winId)
            val rem = JSONArray()
            for (id in p.removedIds) rem.put(id)
            put("removed_ids", rem)
            val add = JSONArray()
            for (n in p.addedNodes) add.put(wireframeNodeToJson(n))
            put("added_nodes", add)
            val upd = JSONArray()
            for (u in p.updatedNodes) upd.put(nodeUpdateToJson(u))
            put("updated_nodes", upd)
        }
        is RecordPayload.TouchEvent -> JSONObject().apply {
            put("type", "touch_event")
            put("phase", p.phase.wireName)
            put("pointer_id", p.pointerId)
            put("x_dp", p.xDp)
            put("y_dp", p.yDp)
            p.swipe?.let { s ->
                put("swipe", JSONObject().put("end_x_dp", s.endXDp).put("end_y_dp", s.endYDp).put("direction", s.direction.wireName))
            }
            put("target_node_id", p.targetNodeId)
        }
        is RecordPayload.ScrollEvent -> JSONObject().apply {
            put("type", "scroll_event")
            put("node_id", p.nodeId)
            put("scroll_x", p.scrollX)
            put("scroll_y", p.scrollY)
            put("viewport_h", p.viewportH)
            put("content_h", p.contentH)
        }
        is RecordPayload.NavigationEvent -> JSONObject().apply {
            put("type", "navigation_event")
            put("route_sid", p.routeSid)
            put("prev_route_sid", p.prevRouteSid)
            put("nav_type", p.navType.wireName)
        }
        is RecordPayload.ViewportEvent -> JSONObject().apply {
            put("type", "viewport_event")
            put("w_dp", p.wDp)
            put("h_dp", p.hDp)
            put("orientation", p.orientation.wireName)
            put("kb_visible", p.kbVisible)
            put("kb_h_dp", p.kbHDp)
            put("safe_top", p.safeTop)
            put("safe_bottom", p.safeBottom)
        }
        is RecordPayload.MaskRegion -> JSONObject().apply {
            put("type", "mask_region")
            put("win_id", p.winId)
            val boxes = JSONArray()
            for (b in p.boxes) {
                boxes.put(JSONObject().put("x", b.x).put("y", b.y).put("w", b.w).put("h", b.h).put("reason", b.reason.wireName))
            }
            put("boxes", boxes)
        }
        is RecordPayload.DirtyTileFrame -> JSONObject().apply {
            put("type", "dirty_tile_frame")
            put("win_id", p.winId)
            put("fmt", p.fmt.wireName)
            put("scale_x100", p.scaleX100)
            val tiles = JSONArray()
            for (t in p.tiles) {
                tiles.put(JSONObject().put("x", t.x).put("y", t.y).put("w", t.w).put("h", t.h).put("data", RtrpHex.bytesToHex(t.data)))
            }
            put("tiles", tiles)
        }
        is RecordPayload.LifecycleEvent -> JSONObject().apply {
            put("type", "lifecycle_event")
            put("state", p.state.wireName)
            put("dropped_count", p.droppedCount)
        }
        is RecordPayload.CustomMarker -> JSONObject().apply {
            put("type", "custom_marker")
            put("event_uuid", p.eventUuid)
            put("event_name_sid", p.eventNameSid)
        }
        is RecordPayload.StringTableAppend -> JSONObject().apply {
            put("type", "string_table_append")
            val arr = JSONArray()
            for (s in p.strings) arr.put(s)
            put("strings", arr)
        }
        is RecordPayload.Unknown -> JSONObject().apply {
            put("type", "unknown")
            put("record_type", p.recordType)
            put("raw_payload", RtrpHex.bytesToHex(p.rawPayload))
        }
    }

    private fun assertJsonEquals(expected: Any?, actual: Any?, path: String) {
        when {
            expected is JSONObject && actual is JSONObject -> {
                assertEquals(expected.keySet(), actual.keySet(), "$path keys mismatch")
                for (k in expected.keySet()) {
                    assertJsonEquals(expected.get(k), actual.get(k), "$path.$k")
                }
            }
            expected is JSONArray && actual is JSONArray -> {
                assertEquals(expected.length(), actual.length(), "$path array length mismatch")
                for (i in 0 until expected.length()) {
                    assertJsonEquals(expected.get(i), actual.get(i), "$path[$i]")
                }
            }
            expected is Number && actual is Number -> {
                assertEquals(expected.toLong(), actual.toLong(), "$path numeric mismatch")
            }
            else -> {
                assertNotNull(actual, "$path null mismatch")
                assertEquals(expected, actual, "$path value mismatch")
            }
        }
    }
}
