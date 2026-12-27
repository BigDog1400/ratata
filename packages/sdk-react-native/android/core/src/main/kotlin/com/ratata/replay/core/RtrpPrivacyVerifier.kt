package com.ratata.replay.core

/**
 * Verifies structural RTRP v1 privacy invariants, cycle-safe masked-ancestor subtree propagation,
 * zero secret canary leakage across raw wire / decompressed payload / decoded AST,
 * and zero password-length side-channel invariance.
 *
 * Parity with `packages/replay-protocol/src/privacy.ts`.
 */
object RtrpPrivacyVerifier {

    enum class PrivacyViolationCode(val code: String) {
        MASKED_NODE_HAS_TEXT("masked_node_has_text"),
        SECURE_WINDOW_HAS_NODES("secure_window_has_nodes"),
        MASKED_DELTA_HAS_TEXT("masked_delta_has_text"),
        INCONSISTENT_DELTA_FLAGS("inconsistent_delta_flags"),
        UNMASKED_TEXT_IN_MASKED_SUBTREE("unmasked_text_in_masked_subtree"),
        DELTA_TEXT_ON_MASKED_NODE("delta_text_on_masked_node"),
        DELTA_NODES_IN_SECURE_WINDOW("delta_nodes_in_secure_window"),
        CANARY_IN_STRING_TABLE("canary_in_string_table"),
        CANARY_IN_DECODED_RECORD("canary_in_decoded_record"),
        CANARY_IN_UNCOMPRESSED_PAYLOAD("canary_in_uncompressed_payload"),
        CANARY_IN_WIRE_BYTES("canary_in_wire_bytes"),
        CANARY_IN_WEB_NDJSON("canary_in_web_ndjson"),
        WIRE_DECODE_ERROR("wire_decode_error"),
    }

    data class PrivacyViolationDetail(
        val code: PrivacyViolationCode,
        val message: String,
        val recordIndex: Int? = null,
        val winId: Long? = null,
        val nodeId: Long? = null,
        val ancestorNodeId: Long? = null,
        val canary: String? = null,
    )

    data class PrivacyVerificationResult(
        val ok: Boolean,
        val violations: List<PrivacyViolationDetail>,
    )

    data class WirePrivacyVerificationResult(
        val ok: Boolean,
        val violations: List<PrivacyViolationDetail>,
        val wireByteLength: Int,
        val uncompressedByteLength: Int?,
    )

    data class PasswordLengthInvarianceResult(
        val ok: Boolean,
        val shortWireLen: Int,
        val longWireLen: Int,
        val shortUncompressedLen: Int?,
        val longUncompressedLen: Int?,
        val bytesIdentical: Boolean,
        val shortPrivacy: WirePrivacyVerificationResult,
        val longPrivacy: WirePrivacyVerificationResult,
    )

    private class NormalizedCanary(val text: String, val bytes: ByteArray)

    private class TrackedNode(
        val nodeId: Long,
        var parentId: Long,
        var masked: Boolean,
        var hasText: Boolean,
    )

    private fun normalizeCanaries(canaries: List<String>): List<NormalizedCanary> {
        if (canaries.isEmpty()) return emptyList()
        val seen = HashSet<String>()
        val out = ArrayList<NormalizedCanary>(canaries.size)
        for (c in canaries) {
            if (c.isEmpty() || !seen.add(c)) continue
            out.add(NormalizedCanary(c, c.encodeToByteArray()))
        }
        return out
    }

    private fun resolveSid(table: List<String>, sid: Long?): String {
        if (sid == null || sid < 0L || sid >= table.size.toLong()) return ""
        return table[sid.toInt()]
    }

    private fun scanStringForCanaries(
        value: String,
        canaries: List<NormalizedCanary>,
        code: PrivacyViolationCode,
        violations: MutableList<PrivacyViolationDetail>,
        recordIndex: Int? = null,
        winId: Long? = null,
        nodeId: Long? = null,
    ) {
        for (canary in canaries) {
            if (value.contains(canary.text)) {
                violations.add(
                    PrivacyViolationDetail(
                        code = code,
                        message = "canary leaked in ${code.code}",
                        recordIndex = recordIndex,
                        winId = winId,
                        nodeId = nodeId,
                        canary = canary.text,
                    ),
                )
            }
        }
    }

    private fun scanBytesForCanaries(
        bytes: ByteArray,
        canaries: List<NormalizedCanary>,
        code: PrivacyViolationCode,
        violations: MutableList<PrivacyViolationDetail>,
        recordIndex: Int? = null,
        winId: Long? = null,
    ) {
        for (canary in canaries) {
            val needle = canary.bytes
            val limit = bytes.size - needle.size
            for (i in 0..limit) {
                var matched = true
                for (j in needle.indices) {
                    if (bytes[i + j] != needle[j]) {
                        matched = false
                        break
                    }
                }
                if (matched) {
                    violations.add(
                        PrivacyViolationDetail(
                            code = code,
                            message = "canary bytes leaked in ${code.code}",
                            recordIndex = recordIndex,
                            winId = winId,
                            canary = canary.text,
                        ),
                    )
                    break
                }
            }
        }
    }

    private fun hasInconsistentDeltaFlags(upd: NodeUpdate): Boolean {
        val f = upd.flags ?: return false
        return ((f and RtrpConstants.NODE_FLAG_HAS_BG) == 0 && upd.bgRgba != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_FG) == 0 && upd.fgRgba != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_BORDER) == 0 && upd.border != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_RADIUS) == 0 && upd.radiusDp != null) ||
            ((f and RtrpConstants.NODE_FLAG_OPACITY_LT_1) == 0 && upd.opacity != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_TEXT) == 0 && upd.text != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_SCROLL) == 0 && upd.scroll != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_TEST_ID) == 0 && upd.testIdSid != null) ||
            ((f and RtrpConstants.NODE_FLAG_HAS_MASK_REASON) == 0 && upd.maskReason != null)
    }

    private fun checkMaskedSubtreePropagation(
        winId: Long,
        nodes: Map<Long, TrackedNode>,
        recordIndex: Int,
        violations: MutableList<PrivacyViolationDetail>,
    ) {
        val cache = HashMap<Long, Long?>()

        fun findMaskedAncestor(startNodeId: Long): Long? {
            val visited = HashSet<Long>()
            val trail = ArrayList<Long>()
            var currId = startNodeId
            var found: Long? = null

            while (currId != 0L) {
                if (cache.containsKey(currId)) {
                    found = cache[currId]
                    break
                }
                if (!visited.add(currId)) {
                    found = null
                    break
                }
                val node = nodes[currId]
                if (node == null) {
                    found = null
                    break
                }
                trail.add(currId)
                if (node.masked) {
                    found = node.nodeId
                    break
                }
                currId = node.parentId
            }

            for (id in trail) {
                cache[id] = found
            }
            return found
        }

        for (node in nodes.values) {
            if (!node.hasText || node.masked) continue
            val ancestorNodeId = findMaskedAncestor(node.parentId)
            if (ancestorNodeId != null) {
                violations.add(
                    PrivacyViolationDetail(
                        code = PrivacyViolationCode.UNMASKED_TEXT_IN_MASKED_SUBTREE,
                        message = "unmasked node with text inside masked ancestor subtree",
                        recordIndex = recordIndex,
                        winId = winId,
                        nodeId = node.nodeId,
                        ancestorNodeId = ancestorNodeId,
                    ),
                )
            }
        }
    }

    /** Strips text from a [WireframeNode] and marks it masked with zero password-length side-channel. */
    fun maskWireframeNode(node: WireframeNode, reason: MaskReason? = null): WireframeNode =
        node.copy(
            masked = true,
            text = null,
            maskReason = reason ?: node.maskReason ?: MaskReason.EXPLICIT_MASK,
        )

    /** Verifies all structural RTRP privacy invariants and secret canary zero-leak on a decoded [RtrpChunk]. */
    fun verifyChunkPrivacy(
        chunk: RtrpChunk,
        canaries: List<String> = emptyList(),
    ): PrivacyVerificationResult {
        val normCanaries = normalizeCanaries(canaries)
        val violations = ArrayList<PrivacyViolationDetail>()

        scanStringForCanaries(chunk.header.sdkVer, normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations)
        scanBytesForCanaries(chunk.header.extensions, normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations)

        when (val payload = chunk.payload) {
            is RtrpPayload.WebNdjson -> {
                if (normCanaries.isNotEmpty()) {
                    for (i in payload.lines.indices) {
                        val line = payload.lines[i]
                        val seenLine = HashSet<String>()
                        for (c in normCanaries) {
                            if (line.contains(c.text)) {
                                seenLine.add(c.text)
                                violations.add(
                                    PrivacyViolationDetail(
                                        code = PrivacyViolationCode.CANARY_IN_WEB_NDJSON,
                                        message = "canary leaked in web rrweb NDJSON line",
                                        recordIndex = i,
                                        canary = c.text,
                                    ),
                                )
                            }
                        }
                        try {
                            RtrpCodec.validateJsonObjectLine(line) { decodedStr ->
                                for (c in normCanaries) {
                                    if (!seenLine.contains(c.text) && decodedStr.contains(c.text)) {
                                        seenLine.add(c.text)
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.CANARY_IN_WEB_NDJSON,
                                                message = "canary leaked in web rrweb NDJSON string value",
                                                recordIndex = i,
                                                canary = c.text,
                                            ),
                                        )
                                    }
                                }
                            }
                        } catch (_: RtrpException) {
                            // Handled by wire decoder
                        }
                    }
                }
                return PrivacyVerificationResult(violations.isEmpty(), violations)
            }
            is RtrpPayload.Mobile -> {
                val stringTable = ArrayList<String>().apply { add("") }
                val secureWindows = HashSet<Long>()
                val trackedWindows = HashMap<Long, MutableMap<Long, TrackedNode>>()

                for (recordIndex in payload.records.indices) {
                    when (val p = payload.records[recordIndex].payload) {
                        is RecordPayload.StringTableAppend -> {
                            for (str in p.strings) {
                                stringTable.add(str)
                                scanStringForCanaries(
                                    str,
                                    normCanaries,
                                    PrivacyViolationCode.CANARY_IN_STRING_TABLE,
                                    violations,
                                    recordIndex = recordIndex,
                                )
                            }
                        }
                        is RecordPayload.SessionMeta -> {
                            scanStringForCanaries(resolveSid(stringTable, p.osVerSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                            scanStringForCanaries(resolveSid(stringTable, p.deviceModelSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                            scanStringForCanaries(resolveSid(stringTable, p.appVerSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                        }
                        is RecordPayload.Keyframe -> {
                            secureWindows.clear()
                            trackedWindows.clear()
                            for (win in p.windows) {
                                val isSecure = (win.winFlags and RtrpConstants.WIN_FLAG_SECURE) != 0
                                if (isSecure) {
                                    secureWindows.add(win.winId)
                                    if (win.nodes.isNotEmpty()) {
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.SECURE_WINDOW_HAS_NODES,
                                                message = "FLAG_SECURE window must have zero nodes",
                                                recordIndex = recordIndex,
                                                winId = win.winId,
                                            ),
                                        )
                                    }
                                }
                                val nodes = LinkedHashMap<Long, TrackedNode>()
                                for (node in win.nodes) {
                                    if (node.masked && node.text != null) {
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.MASKED_NODE_HAS_TEXT,
                                                message = "masked WireframeNode must not carry text",
                                                recordIndex = recordIndex,
                                                winId = win.winId,
                                                nodeId = node.nodeId,
                                            ),
                                        )
                                    }
                                    node.text?.let { t ->
                                        scanStringForCanaries(
                                            resolveSid(stringTable, t.textSid),
                                            normCanaries,
                                            PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                            violations,
                                            recordIndex = recordIndex,
                                            winId = win.winId,
                                            nodeId = node.nodeId,
                                        )
                                    }
                                    scanStringForCanaries(
                                        resolveSid(stringTable, node.testIdSid),
                                        normCanaries,
                                        PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                        violations,
                                        recordIndex = recordIndex,
                                        winId = win.winId,
                                        nodeId = node.nodeId,
                                    )
                                    nodes[node.nodeId] = TrackedNode(node.nodeId, node.parentId, node.masked, node.text != null)
                                }
                                trackedWindows[win.winId] = nodes
                                checkMaskedSubtreePropagation(win.winId, nodes, recordIndex, violations)
                            }
                        }
                        is RecordPayload.DeltaFrame -> {
                            if (secureWindows.contains(p.winId) &&
                                (p.addedNodes.isNotEmpty() || p.updatedNodes.isNotEmpty())
                            ) {
                                violations.add(
                                    PrivacyViolationDetail(
                                        code = PrivacyViolationCode.DELTA_NODES_IN_SECURE_WINDOW,
                                        message = "DeltaFrame attempted to add or update nodes in FLAG_SECURE window",
                                        recordIndex = recordIndex,
                                        winId = p.winId,
                                    ),
                                )
                            }
                            val nodes = trackedWindows.getOrPut(p.winId) { LinkedHashMap() }
                            for (id in p.removedIds) {
                                nodes.remove(id)
                            }
                            for (node in p.addedNodes) {
                                if (node.masked && node.text != null) {
                                    violations.add(
                                        PrivacyViolationDetail(
                                            code = PrivacyViolationCode.MASKED_NODE_HAS_TEXT,
                                            message = "masked added WireframeNode must not carry text",
                                            recordIndex = recordIndex,
                                            winId = p.winId,
                                            nodeId = node.nodeId,
                                        ),
                                    )
                                }
                                node.text?.let { t ->
                                    scanStringForCanaries(
                                        resolveSid(stringTable, t.textSid),
                                        normCanaries,
                                        PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                        violations,
                                        recordIndex = recordIndex,
                                        winId = p.winId,
                                        nodeId = node.nodeId,
                                    )
                                }
                                scanStringForCanaries(
                                    resolveSid(stringTable, node.testIdSid),
                                    normCanaries,
                                    PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                    violations,
                                    recordIndex = recordIndex,
                                    winId = p.winId,
                                    nodeId = node.nodeId,
                                )
                                nodes[node.nodeId] = TrackedNode(node.nodeId, node.parentId, node.masked, node.text != null)
                            }
                            for (upd in p.updatedNodes) {
                                val f = upd.flags
                                if (f != null) {
                                    if ((f and RtrpConstants.NODE_FLAG_MASKED) != 0 &&
                                        ((f and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0 || upd.text != null)
                                    ) {
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.MASKED_DELTA_HAS_TEXT,
                                                message = "DeltaFrame NodeUpdate sets masked with text",
                                                recordIndex = recordIndex,
                                                winId = p.winId,
                                                nodeId = upd.nodeId,
                                            ),
                                        )
                                    } else if (hasInconsistentDeltaFlags(upd)) {
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.INCONSISTENT_DELTA_FLAGS,
                                                message = "DeltaFrame NodeUpdate has inconsistent attribute flags",
                                                recordIndex = recordIndex,
                                                winId = p.winId,
                                                nodeId = upd.nodeId,
                                            ),
                                        )
                                    }
                                }
                                upd.text?.let { t ->
                                    scanStringForCanaries(
                                        resolveSid(stringTable, t.textSid),
                                        normCanaries,
                                        PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                        violations,
                                        recordIndex = recordIndex,
                                        winId = p.winId,
                                        nodeId = upd.nodeId,
                                    )
                                }
                                scanStringForCanaries(
                                    resolveSid(stringTable, upd.testIdSid),
                                    normCanaries,
                                    PrivacyViolationCode.CANARY_IN_DECODED_RECORD,
                                    violations,
                                    recordIndex = recordIndex,
                                    winId = p.winId,
                                    nodeId = upd.nodeId,
                                )
                                val tracked = nodes[upd.nodeId]
                                if (tracked != null) {
                                    upd.parentId?.let { tracked.parentId = it }
                                    if (f != null) {
                                        tracked.masked = (f and RtrpConstants.NODE_FLAG_MASKED) != 0
                                        tracked.hasText = (f and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0
                                    } else if (tracked.masked && upd.text != null) {
                                        violations.add(
                                            PrivacyViolationDetail(
                                                code = PrivacyViolationCode.DELTA_TEXT_ON_MASKED_NODE,
                                                message = "DeltaFrame attached text to already-masked node",
                                                recordIndex = recordIndex,
                                                winId = p.winId,
                                                nodeId = upd.nodeId,
                                            ),
                                        )
                                    }
                                    if (upd.text != null) {
                                        tracked.hasText = true
                                    }
                                } else {
                                    nodes[upd.nodeId] = TrackedNode(
                                        nodeId = upd.nodeId,
                                        parentId = upd.parentId ?: 0L,
                                        masked = f != null && (f and RtrpConstants.NODE_FLAG_MASKED) != 0,
                                        hasText = upd.text != null || (f != null && (f and RtrpConstants.NODE_FLAG_HAS_TEXT) != 0),
                                    )
                                }
                            }
                            checkMaskedSubtreePropagation(p.winId, nodes, recordIndex, violations)
                        }
                        is RecordPayload.NavigationEvent -> {
                            scanStringForCanaries(resolveSid(stringTable, p.routeSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                            scanStringForCanaries(resolveSid(stringTable, p.prevRouteSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                        }
                        is RecordPayload.CustomMarker -> {
                            scanStringForCanaries(resolveSid(stringTable, p.eventNameSid), normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                        }
                        is RecordPayload.DirtyTileFrame -> {
                            for (tile in p.tiles) {
                                scanBytesForCanaries(tile.data, normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex, winId = p.winId)
                            }
                        }
                        is RecordPayload.Unknown -> {
                            scanBytesForCanaries(p.rawPayload, normCanaries, PrivacyViolationCode.CANARY_IN_DECODED_RECORD, violations, recordIndex = recordIndex)
                        }
                        else -> Unit
                    }
                }
                return PrivacyVerificationResult(violations.isEmpty(), violations)
            }
        }
    }

    /**
     * Verifies raw RTRP wire bytes, decompressed payload bytes, and decoded records for
     * zero secret canary leaks and zero structural privacy violations.
     */
    fun verifyWirePrivacy(
        rawBytes: ByteArray,
        canaries: List<String> = emptyList(),
    ): WirePrivacyVerificationResult {
        val normCanaries = normalizeCanaries(canaries)
        val violations = ArrayList<PrivacyViolationDetail>()

        scanBytesForCanaries(rawBytes, normCanaries, PrivacyViolationCode.CANARY_IN_WIRE_BYTES, violations)

        val decoded = try {
            RtrpCodec.decodeChunkDetailed(rawBytes)
        } catch (e: Throwable) {
            val rtrpCode = (e as? RtrpException)?.errorCode
            val code = when (rtrpCode) {
                RtrpErrorCode.PRIVACY_VIOLATION -> PrivacyViolationCode.MASKED_NODE_HAS_TEXT
                RtrpErrorCode.INCONSISTENT_DELTA_FLAGS -> PrivacyViolationCode.INCONSISTENT_DELTA_FLAGS
                else -> PrivacyViolationCode.WIRE_DECODE_ERROR
            }
            violations.add(
                PrivacyViolationDetail(
                    code = code,
                    message = "wire decode failed: ${rtrpCode?.code ?: e.message}",
                ),
            )
            return WirePrivacyVerificationResult(
                ok = false,
                violations = violations,
                wireByteLength = rawBytes.size,
                uncompressedByteLength = null,
            )
        }

        scanBytesForCanaries(
            decoded.rawPayload,
            normCanaries,
            PrivacyViolationCode.CANARY_IN_UNCOMPRESSED_PAYLOAD,
            violations,
        )

        val chunkRes = verifyChunkPrivacy(decoded.chunk, canaries)
        violations.addAll(chunkRes.violations)

        return WirePrivacyVerificationResult(
            ok = violations.isEmpty(),
            violations = violations,
            wireByteLength = rawBytes.size,
            uncompressedByteLength = decoded.rawPayload.size,
        )
    }

    /**
     * Verifies zero password-length side-channel and zero canary leaks between two RTRP wire
     * chunks captured with passwords of different lengths.
     */
    fun verifyPasswordLengthInvariance(
        shortPasswordWireBytes: ByteArray,
        longPasswordWireBytes: ByteArray,
        shortCanary: String,
        longCanary: String,
    ): PasswordLengthInvarianceResult {
        val canaries = listOf(shortCanary, longCanary)
        val shortPrivacy = verifyWirePrivacy(shortPasswordWireBytes, canaries)
        val longPrivacy = verifyWirePrivacy(longPasswordWireBytes, canaries)
        val shortWireLen = shortPasswordWireBytes.size
        val longWireLen = longPasswordWireBytes.size
        val shortUncompressedLen = shortPrivacy.uncompressedByteLength
        val longUncompressedLen = longPrivacy.uncompressedByteLength
        val identical = shortPasswordWireBytes.contentEquals(longPasswordWireBytes)

        return PasswordLengthInvarianceResult(
            ok = shortPrivacy.ok &&
                longPrivacy.ok &&
                shortWireLen == longWireLen &&
                shortUncompressedLen == longUncompressedLen &&
                identical,
            shortWireLen = shortWireLen,
            longWireLen = longWireLen,
            shortUncompressedLen = shortUncompressedLen,
            longUncompressedLen = longUncompressedLen,
            bytesIdentical = identical,
            shortPrivacy = shortPrivacy,
            longPrivacy = longPrivacy,
        )
    }
}
