package com.ratata.replay.core

/**
 * Pure P0/P1/P2 privacy policy engine, canonical `<RatataMask>`/`<RatataUnmask>` tag parser,
 * and PII scrubber (Luhn-validated 13–19 digit payment cards, emails, SSNs, phone numbers).
 *
 * Hard Guarantees:
 * - P0 (FLAG_SECURE, password inputs, sensitive inputs, fail-closed errors) CANNOT be disabled
 *   by configuration or overridden by `<RatataUnmask>`.
 * - Ancestor `<RatataMask>` unconditionally propagates to ALL descendants; descendant `<RatataUnmask>`
 *   CANNOT override an ancestor mask.
 * - Zero password-length side-channel: masked nodes ALWAYS omit text (`masked = true`, `text = null`).
 */
data class MaskPolicyConfig(
    val maskAllTextInputs: Boolean = true,
    val maskAllText: Boolean = false,
    val maskAllImages: Boolean = false,
    val piiScrubber: Boolean = true,
    val maskNativeIdPrefix: String = DEFAULT_MASK_PREFIX,
    val unmaskNativeIdPrefix: String = DEFAULT_UNMASK_PREFIX,
) {
    companion object {
        const val DEFAULT_MASK_PREFIX = "__ratata_mask__"
        const val DEFAULT_UNMASK_PREFIX = "__ratata_unmask__"
    }

    fun normalizedMaskPrefix(): String =
        maskNativeIdPrefix.trimEnd(':').ifEmpty { DEFAULT_MASK_PREFIX }

    fun normalizedUnmaskPrefix(): String =
        unmaskNativeIdPrefix.trimEnd(':').ifEmpty { DEFAULT_UNMASK_PREFIX }

    fun toWireBitmask(): Int {
        var bits = 0
        if (maskAllTextInputs) bits = bits or RtrpConstants.MASK_POLICY_ALL_TEXT_INPUTS
        if (maskAllText) bits = bits or RtrpConstants.MASK_POLICY_ALL_TEXT
        if (maskAllImages) bits = bits or RtrpConstants.MASK_POLICY_ALL_IMAGES
        if (piiScrubber) bits = bits or RtrpConstants.MASK_POLICY_PII_SCRUBBER
        return bits
    }
}

sealed class NativeIdDirective {
    object None : NativeIdDirective()
    data class Mask(val reason: MaskReason, val userNativeId: String?) : NativeIdDirective()
    data class Unmask(val userNativeId: String?) : NativeIdDirective()
}

data class ViewPrivacySignals(
    val isPasswordInput: Boolean = false,
    val isSensitiveInput: Boolean = false,
    val isTextInput: Boolean = false,
    val isWebViewOrMedia: Boolean = false,
    val isImage: Boolean = false,
    val hasText: Boolean = false,
    val rawText: String? = null,
    val nativeIdTag: String? = null,
    val ancestorMasked: Boolean = false,
    val ancestorMaskReason: MaskReason? = null,
    val ancestorExplicitUnmask: Boolean = false,
)

data class PrivacyDecision(
    val masked: Boolean,
    val maskReason: MaskReason?,
    val sanitizedText: String?,
    val propagateMaskToChildren: Boolean,
    val propagateMaskReason: MaskReason?,
    val propagateExplicitUnmask: Boolean,
    val cleanedTestId: String?,
)

object PrivacyMaskingEngine {

    /**
     * Parses canonical `<RatataMask>` / `<RatataUnmask>` `nativeID` strings per `SCOPE.md` §3:
     * - Bare `"__ratata_mask__"` -> `Mask(EXPLICIT_MASK, null)`
     * - `"__ratata_mask__:<reason>"` -> `Mask(parsedReason ?: EXPLICIT_MASK, null)`
     * - `"__ratata_mask__:<reason>:<userNativeId>"` -> `Mask(parsedReason ?: EXPLICIT_MASK, userNativeId)`
     * - Bare `"__ratata_unmask__"` or `"__ratata_unmask__:<tag>[:<userNativeId>]"` -> `Unmask(userNativeId)`
     *
     * Canonical default prefixes (`__ratata_mask__`, `__ratata_unmask__`) are ALWAYS evaluated
     * alongside any custom prefixes configured via `setMaskRules`, deduplicated when equal,
     * with strict exact-or-`:` delimiter matching (matching iOS `PrivacyMaskingEngine.swift`).
     */
    fun parseNativeIdDirective(
        rawTag: String?,
        config: MaskPolicyConfig = MaskPolicyConfig(),
    ): NativeIdDirective {
        if (rawTag.isNullOrEmpty()) return NativeIdDirective.None

        val defaultMask = MaskPolicyConfig.DEFAULT_MASK_PREFIX
        val customMask = config.normalizedMaskPrefix()
        matchMaskPrefix(rawTag, defaultMask)?.let { return it }
        if (customMask != defaultMask) {
            matchMaskPrefix(rawTag, customMask)?.let { return it }
        }

        val defaultUnmask = MaskPolicyConfig.DEFAULT_UNMASK_PREFIX
        val customUnmask = config.normalizedUnmaskPrefix()
        matchUnmaskPrefix(rawTag, defaultUnmask)?.let { return it }
        if (customUnmask != defaultUnmask) {
            matchUnmaskPrefix(rawTag, customUnmask)?.let { return it }
        }

        return NativeIdDirective.None
    }

    /**
     * Returns true iff [rawTag] matches any active mask or unmask directive prefix (default or custom)
     * on an exact or `:` delimiter boundary. Used by `AndroidViewExtractor` for `view.tag` fallback.
     */
    fun isDirectiveTag(
        rawTag: String?,
        config: MaskPolicyConfig = MaskPolicyConfig(),
    ): Boolean {
        if (rawTag.isNullOrEmpty()) return false

        val defaultMask = MaskPolicyConfig.DEFAULT_MASK_PREFIX
        val customMask = config.normalizedMaskPrefix()
        if (matchesPrefixBoundary(rawTag, defaultMask)) return true
        if (customMask != defaultMask && matchesPrefixBoundary(rawTag, customMask)) return true

        val defaultUnmask = MaskPolicyConfig.DEFAULT_UNMASK_PREFIX
        val customUnmask = config.normalizedUnmaskPrefix()
        if (matchesPrefixBoundary(rawTag, defaultUnmask)) return true
        if (customUnmask != defaultUnmask && matchesPrefixBoundary(rawTag, customUnmask)) return true

        return false
    }

    private fun matchesPrefixBoundary(rawTag: String, prefix: String): Boolean =
        rawTag == prefix ||
            (rawTag.length > prefix.length && rawTag.startsWith(prefix) && rawTag[prefix.length] == ':')

    private fun matchMaskPrefix(rawTag: String, prefix: String): NativeIdDirective.Mask? {
        if (rawTag == prefix) {
            return NativeIdDirective.Mask(MaskReason.EXPLICIT_MASK, null)
        }
        if (rawTag.length > prefix.length && rawTag.startsWith(prefix) && rawTag[prefix.length] == ':') {
            val rest = rawTag.substring(prefix.length + 1)
            val colonIdx = rest.indexOf(':')
            val reasonPart = if (colonIdx >= 0) rest.substring(0, colonIdx) else rest
            val userPart = if (colonIdx >= 0) rest.substring(colonIdx + 1).ifEmpty { null } else null
            val parsedReason = if (reasonPart.isEmpty()) {
                MaskReason.EXPLICIT_MASK
            } else {
                MaskReason.fromWireNameOrNull(reasonPart) ?: MaskReason.EXPLICIT_MASK
            }
            return NativeIdDirective.Mask(parsedReason, userPart)
        }
        return null
    }

    private fun matchUnmaskPrefix(rawTag: String, prefix: String): NativeIdDirective.Unmask? {
        if (rawTag == prefix) {
            return NativeIdDirective.Unmask(null)
        }
        if (rawTag.length > prefix.length && rawTag.startsWith(prefix) && rawTag[prefix.length] == ':') {
            val rest = rawTag.substring(prefix.length + 1)
            val colonIdx = rest.indexOf(':')
            val userPart = if (colonIdx >= 0) {
                rest.substring(colonIdx + 1).ifEmpty { null }
            } else {
                // If single token like "__ratata_unmask__:explicit", no user nativeID
                if (rest == "explicit" || rest.isEmpty()) null else rest
            }
            return NativeIdDirective.Unmask(userPart)
        }
        return null
    }

    /**
     * Evaluates synchronous P0/P1/P2 masking rules for a single view node.
     */
    fun evaluate(
        signals: ViewPrivacySignals,
        config: MaskPolicyConfig = MaskPolicyConfig(),
    ): PrivacyDecision {
        val directive = parseNativeIdDirective(signals.nativeIdTag, config)
        val cleanedTestId = when (directive) {
            is NativeIdDirective.Mask -> directive.userNativeId
            is NativeIdDirective.Unmask -> directive.userNativeId
            is NativeIdDirective.None -> signals.nativeIdTag
        }

        // 1. P0 (UNCONDITIONAL, IMMUTABLE — never overridden by config or <RatataUnmask>)
        if (signals.isPasswordInput) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.PASSWORD_INPUT,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.PASSWORD_INPUT,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }
        if (signals.isSensitiveInput) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.SENSITIVE_INPUT,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.SENSITIVE_INPUT,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        // 2. Hard Subtree Rule: Ancestor mask ALWAYS wins over descendant <RatataUnmask>!
        if (signals.ancestorMasked) {
            val inheritedReason = signals.ancestorMaskReason ?: MaskReason.EXPLICIT_MASK
            return PrivacyDecision(
                masked = true,
                maskReason = inheritedReason,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = inheritedReason,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        // 3. Explicit <RatataMask> on this node (P1, propagates unconditionally to all descendants)
        if (directive is NativeIdDirective.Mask) {
            return PrivacyDecision(
                masked = true,
                maskReason = directive.reason,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = directive.reason,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        val explicitUnmask = (directive is NativeIdDirective.Unmask) || signals.ancestorExplicitUnmask

        // 4. P1: WebView/SurfaceView/TextureView/VideoView are opaque to native masking
        //    and MUST remain masked even under direct or ancestor <RatataUnmask>.
        if (signals.isWebViewOrMedia) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.WEB_VIEW_OR_MEDIA,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.WEB_VIEW_OR_MEDIA,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        // P1: Default text inputs (can be selectively unmasked ONLY by explicit <RatataUnmask> when no ancestor mask/P0)
        if (signals.isTextInput && config.maskAllTextInputs && !explicitUnmask) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.TEXT_INPUT_DEFAULT,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.TEXT_INPUT_DEFAULT,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        // 5. P2 (Configurable policies — overridable by <RatataUnmask>, propagate mask to descendants)
        if (signals.isImage && config.maskAllImages && !explicitUnmask) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.ALL_IMAGES_POLICY,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.ALL_IMAGES_POLICY,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        if (signals.hasText && config.maskAllText && !explicitUnmask) {
            return PrivacyDecision(
                masked = true,
                maskReason = MaskReason.ALL_TEXT_POLICY,
                sanitizedText = null,
                propagateMaskToChildren = true,
                propagateMaskReason = MaskReason.ALL_TEXT_POLICY,
                propagateExplicitUnmask = false,
                cleanedTestId = cleanedTestId,
            )
        }

        // 6. P2 PII Scrubber on unmasked text
        val text = signals.rawText
        if (signals.hasText && text != null && config.piiScrubber && !explicitUnmask) {
            if (PiiScrubber.containsPii(text)) {
                return PrivacyDecision(
                    masked = true,
                    maskReason = MaskReason.PII_SCRUBBER,
                    sanitizedText = null,
                    propagateMaskToChildren = true,
                    propagateMaskReason = MaskReason.PII_SCRUBBER,
                    propagateExplicitUnmask = false,
                    cleanedTestId = cleanedTestId,
                )
            }
        }

        return PrivacyDecision(
            masked = false,
            maskReason = null,
            sanitizedText = if (signals.hasText) text else null,
            propagateMaskToChildren = false,
            propagateMaskReason = null,
            propagateExplicitUnmask = explicitUnmask,
            cleanedTestId = cleanedTestId,
        )
    }

    /** Fail-closed decision emitted whenever view inspection throws any [Throwable]. */
    fun failClosedDecision(): PrivacyDecision = PrivacyDecision(
        masked = true,
        maskReason = MaskReason.FAIL_CLOSED_ERROR,
        sanitizedText = null,
        propagateMaskToChildren = true,
        propagateMaskReason = MaskReason.FAIL_CLOSED_ERROR,
        propagateExplicitUnmask = false,
        cleanedTestId = null,
    )
}

/**
 * Pure PII detector supporting Luhn-validated 13–19 digit payment cards, email addresses,
 * US Social Security Numbers, international/NANP phone numbers, and 3-segment JWT tokens.
 *
 * All scanners are strictly $O(N)$ linear-time without backtracking regexes so evaluating
 * unmasked `TextView` strings on the Android UI thread can never trigger ReDoS/ANR.
 */
object PiiScrubber {
    private const val MAX_CARD_DIGITS = 19
    private const val MIN_CARD_DIGITS = 13

    private fun isAsciiLetter(c: Char): Boolean = (c in 'A'..'Z') || (c in 'a'..'z')
    private fun isAsciiDigit(c: Char): Boolean = c in '0'..'9'
    private fun isWordChar(c: Char): Boolean = isAsciiLetter(c) || isAsciiDigit(c) || c == '_'
    private fun isBase64UrlChar(c: Char): Boolean =
        isAsciiLetter(c) || isAsciiDigit(c) || c == '-' || c == '_'

    private fun isEmailLocalChar(c: Char): Boolean =
        isAsciiLetter(c) || isAsciiDigit(c) || c == '.' || c == '_' || c == '%' || c == '+' || c == '-'

    private fun isEmailDomainLabelChar(c: Char): Boolean =
        isAsciiLetter(c) || isAsciiDigit(c) || c == '-'

    private fun isHorizontalSpace(c: Char): Boolean = c == ' ' || c == '\t'

    private fun isPhoneSep(c: Char): Boolean =
        c == ' ' || c == '\t' || c == '.' || c == '-'

    /** Verifies a digit-only string passes the Luhn mod-10 checksum. */
    fun isValidLuhn(digits: String): Boolean {
        if (digits.length !in MIN_CARD_DIGITS..MAX_CARD_DIGITS) return false
        var sum = 0
        var doubleDigit = false
        for (i in digits.length - 1 downTo 0) {
            val c = digits[i]
            if (c !in '0'..'9') return false
            var d = c - '0'
            if (doubleDigit) {
                d *= 2
                if (d > 9) d -= 9
            }
            sum += d
            doubleDigit = !doubleDigit
        }
        return sum % 10 == 0
    }

    /**
     * Strictly $O(N)$ digit-group sub-slice Luhn scanner.
     *
     * Tracks a bounded sliding window of at most 19 contiguous digit groups separated by a single
     * `' '` or `'-'` and evaluates Luhn right-to-left over every group suffix totaling 13–19 digits.
     * This prevents preceding space-separated numbers (e.g., ZIP codes, quantities, years, order IDs)
     * from greedily swallowing the prefix of a real credit card while still rejecting 20+ digit
     * unseparated IDs and non-Luhn numbers.
     */
    fun containsCreditCard(text: String): Boolean {
        val n = text.length
        if (n < MIN_CARD_DIGITS) return false

        var groupLens: IntArray? = null
        var groupSumEven: IntArray? = null
        var groupSumOdd: IntArray? = null
        var windowCount = 0
        var windowHead = 0
        var windowTotalDigits = 0
        var i = 0

        while (i < n) {
            if (!isAsciiDigit(text[i])) {
                i++
                continue
            }
            val gStart = i
            while (i < n && isAsciiDigit(text[i])) {
                i++
            }
            val gEnd = i
            val gLen = gEnd - gStart

            if (gLen > MAX_CARD_DIGITS) {
                // Standalone 20+ digit unseparated token cannot participate in any 13–19 digit card slice.
                windowCount = 0
                windowHead = 0
                windowTotalDigits = 0
            } else {
                // Scan each group's characters strictly ONCE to compute its Luhn contribution for
                // both right-hand parity alignments (even or odd number of digits to its right).
                var sumEven = 0
                var sumOdd = 0
                var dbl = false
                for (idx in gEnd - 1 downTo gStart) {
                    val d = text[idx] - '0'
                    val d2 = if (d >= 5) d * 2 - 9 else d * 2
                    if (dbl) {
                        sumEven += d2
                        sumOdd += d
                    } else {
                        sumEven += d
                        sumOdd += d2
                    }
                    dbl = !dbl
                }

                val lens = groupLens ?: IntArray(MAX_CARD_DIGITS).also { groupLens = it }
                val evens = groupSumEven ?: IntArray(MAX_CARD_DIGITS).also { groupSumEven = it }
                val odds = groupSumOdd ?: IntArray(MAX_CARD_DIGITS).also { groupSumOdd = it }

                if (windowCount == 0) {
                    windowHead = 0
                    windowCount = 1
                } else {
                    windowHead = (windowHead + 1) % MAX_CARD_DIGITS
                    if (windowCount == MAX_CARD_DIGITS) {
                        windowTotalDigits -= lens[windowHead]
                    } else {
                        windowCount++
                    }
                }
                lens[windowHead] = gLen
                evens[windowHead] = sumEven
                odds[windowHead] = sumOdd
                windowTotalDigits += gLen

                if (windowTotalDigits >= MIN_CARD_DIGITS) {
                    var sum = 0
                    var digitCount = 0
                    var slot = windowHead
                    for (step in 0 until windowCount) {
                        val len = lens[slot]
                        if (digitCount + len > MAX_CARD_DIGITS) break
                        sum += if ((digitCount and 1) == 0) evens[slot] else odds[slot]
                        digitCount += len
                        if (digitCount >= MIN_CARD_DIGITS && sum % 10 == 0) {
                            return true
                        }
                        slot = if (slot == 0) MAX_CARD_DIGITS - 1 else slot - 1
                    }
                }
            }

            if (i < n && (text[i] == ' ' || text[i] == '-') && (i + 1 < n && isAsciiDigit(text[i + 1]))) {
                i++
            } else {
                windowCount = 0
                windowHead = 0
                windowTotalDigits = 0
            }
        }
        return false
    }

    /**
     * Strictly $O(N)$ `@`-anchored linear email scanner with zero backtracking and zero allocations.
     */
    fun containsEmail(text: String): Boolean {
        val n = text.length
        if (n < 6) return false // Shortest valid email: a@b.co (6 chars)
        var searchFrom = 1
        while (searchFrom <= n - 5) {
            val at = text.indexOf('@', searchFrom)
            if (at < 0 || at > n - 5) return false
            val prevLocal = text[at - 1]
            if (prevLocal == '.' || !isEmailLocalChar(prevLocal)) {
                searchFrom = at + 1
                continue
            }

            // Scan the full contiguous domain span once; domain characters never contain '@'.
            var scanEnd = at + 1
            while (scanEnd < n && (isEmailDomainLabelChar(text[scanEnd]) || text[scanEnd] == '.')) {
                scanEnd++
            }
            var domainEnd = scanEnd
            // Trim trailing '.' and '-' punctuation (e.g. "alice@example.com...", "alice@example.com-")
            // matching iOS PrivacyMaskingEngine.swift while preserving interior label validation.
            while (domainEnd > at + 1 && (text[domainEnd - 1] == '.' || text[domainEnd - 1] == '-')) {
                domainEnd--
            }

            if (domainEnd - (at + 1) >= 4) { // Shortest valid domain: b.co (4 chars)
                var valid = true
                var labelStart = at + 1
                var labelCount = 0
                var lastLabelLen = 0
                var lastLabelAllLetters = true
                var curAllLetters = true
                var j = at + 1
                while (j <= domainEnd) {
                    if (j == domainEnd || text[j] == '.') {
                        val len = j - labelStart
                        if (len == 0 || text[labelStart] == '-' || text[j - 1] == '-') {
                            valid = false
                            break
                        }
                        labelCount++
                        lastLabelLen = len
                        lastLabelAllLetters = curAllLetters
                        labelStart = j + 1
                        curAllLetters = true
                    } else {
                        if (!isAsciiLetter(text[j])) {
                            curAllLetters = false
                        }
                    }
                    j++
                }
                if (valid && labelCount >= 2 && lastLabelLen >= 2 && lastLabelAllLetters) {
                    return true
                }
            }
            // Domain characters never contain '@', so advancing to scanEnd visits each index O(1) times.
            searchFrom = maxOf(at + 1, scanEnd)
        }
        return false
    }

    /** Strictly $O(N)$ US SSN scanner with word boundaries, consistent separators, and SSA exclusions. */
    fun containsSsn(text: String): Boolean {
        val n = text.length
        if (n < 11) return false
        var i = 0
        while (i <= n - 11) {
            if (isAsciiDigit(text[i]) && (i == 0 || !isWordChar(text[i - 1]))) {
                val tightLeftDash = i >= 2 && text[i - 1] == '-' && isAsciiDigit(text[i - 2])
                if (!tightLeftDash && matchesSsnAt(text, i, n)) return true
            }
            i++
        }
        return false
    }

    private fun matchesSsnAt(text: String, start: Int, n: Int): Boolean {
        val sep = text[start + 3]
        if (sep != '-' && sep != ' ') return false
        if (text[start + 6] != sep) return false

        val c1 = text[start + 1]
        val c2 = text[start + 2]
        if (!isAsciiDigit(c1) || !isAsciiDigit(c2)) return false
        val area = (text[start] - '0') * 100 + (c1 - '0') * 10 + (c2 - '0')
        if (area == 0 || area == 666 || area >= 900) return false

        val g0 = text[start + 4]
        val g1 = text[start + 5]
        if (!isAsciiDigit(g0) || !isAsciiDigit(g1)) return false
        val group = (g0 - '0') * 10 + (g1 - '0')
        if (group == 0) return false

        val s0 = text[start + 7]
        val s1 = text[start + 8]
        val s2 = text[start + 9]
        val s3 = text[start + 10]
        if (!isAsciiDigit(s0) || !isAsciiDigit(s1) || !isAsciiDigit(s2) || !isAsciiDigit(s3)) return false
        val serial = (s0 - '0') * 1000 + (s1 - '0') * 100 + (s2 - '0') * 10 + (s3 - '0')
        if (serial == 0) return false

        val end = start + 11
        if (end < n) {
            if (isWordChar(text[end])) return false
            if (end + 1 < n && text[end] == '-' && isAsciiDigit(text[end + 1])) return false
        }
        return true
    }

    /** Strictly $O(N)$ NANP and international E.164-like phone scanner (10–15 digits). */
    fun containsPhone(text: String): Boolean {
        val n = text.length
        if (n < 10) return false
        var i = 0
        while (i < n) {
            val c = text[i]
            if (c == '+' && i + 10 < n && text[i + 1] in '1'..'9') {
                if (matchesIntlPhoneAt(text, i, n)) return true
            } else if (c in '2'..'9' && i + 9 < n) {
                if (matchesNanpCoreAt(text, i, n)) return true
            }
            i++
        }
        return false
    }

    private fun matchesIntlPhoneAt(text: String, plusIdx: Int, n: Int): Boolean {
        if (plusIdx > 0 && isWordChar(text[plusIdx - 1])) return false
        val limit = minOf(n, plusIdx + 1 + 36)
        var j = plusIdx + 1
        var digits = 0
        var lastWasSep = false
        var inParen = false
        var parenDigits = 0
        var parenGroups = 0
        var lastEndAfterDigitOrClose = plusIdx + 1
        var validAtBoundary = false

        while (j < limit) {
            val c = text[j]
            if (isAsciiDigit(c)) {
                digits++
                if (digits > 15) return validAtBoundary
                if (inParen) {
                    parenDigits++
                    if (parenDigits > 5) return validAtBoundary
                }
                lastWasSep = false
                j++
                lastEndAfterDigitOrClose = j
            } else if (c == '(') {
                if (!inParen && parenGroups == 0 && digits in 1..4 && j + 1 < limit && isAsciiDigit(text[j + 1])) {
                    inParen = true
                    parenDigits = 0
                    lastWasSep = false
                    j++
                } else {
                    break
                }
            } else if (c == ')') {
                if (inParen && parenDigits in 1..5) {
                    inParen = false
                    parenGroups++
                    lastWasSep = false
                    j++
                    lastEndAfterDigitOrClose = j
                } else {
                    break
                }
            } else if (isPhoneSep(c)) {
                if (!inParen && !lastWasSep) {
                    if (isHorizontalSpace(c) && digits in 10..15) {
                        validAtBoundary = true
                    }
                    lastWasSep = true
                    j++
                } else {
                    break
                }
            } else {
                break
            }
        }

        if (validAtBoundary) return true
        if (inParen || digits !in 10..15) return false
        val end = lastEndAfterDigitOrClose
        if (end < n) {
            val next = text[end]
            if (isWordChar(next)) return false
            if (end + 1 < n && (next == '-' || next == '.' || next == ':') && isAsciiDigit(text[end + 1])) {
                return false
            }
        }
        return true
    }

    private fun matchesNanpCoreAt(text: String, start: Int, n: Int): Boolean {
        if (!isAsciiDigit(text[start + 1]) || !isAsciiDigit(text[start + 2])) return false

        val hasOpenParen = start > 0 && text[start - 1] == '('
        if (hasOpenParen) {
            if (start >= 2 && isWordChar(text[start - 2])) return false
        } else if (start > 0) {
            val prev = text[start - 1]
            if (isAsciiDigit(prev)) {
                // Allow ONLY a standalone unseparated 11-digit NANP "1" prefix (e.g. "14155552671").
                if (prev != '1') return false
                if (start >= 2 && isWordChar(text[start - 2])) return false
                if (start >= 3 &&
                    (text[start - 2] == '-' || text[start - 2] == '.' || text[start - 2] == ':') &&
                    isAsciiDigit(text[start - 3])
                ) {
                    return false
                }
                if (!isAsciiDigit(text[start + 3]) || !isAsciiDigit(text[start + 6])) return false
            } else if (isWordChar(prev)) {
                return false
            } else if (start >= 2 && (prev == '-' || prev == '.' || prev == ':') && isAsciiDigit(text[start - 2])) {
                // Allow ONLY a standalone NANP country code "1-" / "1." / "+1-" prefix.
                if (text[start - 2] != '1') return false
                if (start >= 3 && isWordChar(text[start - 3])) return false
                if (start >= 4 &&
                    (text[start - 3] == '-' || text[start - 3] == '.' || text[start - 3] == ':') &&
                    isAsciiDigit(text[start - 4])
                ) {
                    return false
                }
            }
        }

        var p = start + 3
        if (hasOpenParen) {
            if (p >= n || text[p] != ')') return false
            p++
            if (p < n && isPhoneSep(text[p])) p++
            if (p + 7 > n) return false
            if (text[p] !in '2'..'9' || !isAsciiDigit(text[p + 1]) || !isAsciiDigit(text[p + 2])) return false
            p += 3
            if (p < n && isPhoneSep(text[p])) p++
            if (p + 4 > n) return false
        } else {
            val sep1 = if (p < n && isPhoneSep(text[p])) {
                val s = text[p]
                p++
                s
            } else {
                0.toChar()
            }
            if (p + 7 > n) return false
            if (text[p] !in '2'..'9' || !isAsciiDigit(text[p + 1]) || !isAsciiDigit(text[p + 2])) return false
            p += 3
            val sep2 = if (p < n && isPhoneSep(text[p])) {
                val s = text[p]
                p++
                s
            } else {
                0.toChar()
            }
            if ((sep1 == 0.toChar()) != (sep2 == 0.toChar())) return false
            if (p + 4 > n) return false
        }

        if (!isAsciiDigit(text[p]) ||
            !isAsciiDigit(text[p + 1]) ||
            !isAsciiDigit(text[p + 2]) ||
            !isAsciiDigit(text[p + 3])
        ) {
            return false
        }

        val end = p + 4
        if (end < n) {
            val next = text[end]
            if (isWordChar(next)) return false
            if (end + 1 < n && (next == '-' || next == '.' || next == ':') && isAsciiDigit(text[end + 1])) {
                return false
            }
        }
        return true
    }

    /** Strictly $O(N)$ 3-segment base64url JWT detector anchored on `eyJ`. */
    fun containsJwt(text: String): Boolean {
        val n = text.length
        if (n < 26) return false
        var searchFrom = 0
        while (searchFrom <= n - 26) {
            val idx = text.indexOf("eyJ", searchFrom)
            if (idx < 0 || idx > n - 26) return false
            if (idx > 0 && isBase64UrlChar(text[idx - 1])) {
                searchFrom = idx + 3
                continue
            }
            var i = idx + 3
            while (i < n && isBase64UrlChar(text[i])) i++
            val seg1Len = i - idx
            if (seg1Len >= 8 && i < n && text[i] == '.') {
                val seg2Start = i + 1
                i = seg2Start
                while (i < n && isBase64UrlChar(text[i])) i++
                val seg2Len = i - seg2Start
                if (seg2Len >= 8 && i < n && text[i] == '.') {
                    val seg3Start = i + 1
                    i = seg3Start
                    while (i < n && isBase64UrlChar(text[i])) i++
                    val seg3Len = i - seg3Start
                    if (seg3Len >= 8 && !(i < n && text[i] == '.' && i + 1 < n && isBase64UrlChar(text[i + 1]))) {
                        return true
                    }
                }
            }
            searchFrom = maxOf(idx + 3, i)
        }
        return false
    }

    fun containsPii(text: String): Boolean {
        if (text.length < 6) return false
        return containsEmail(text) ||
            containsCreditCard(text) ||
            containsSsn(text) ||
            containsPhone(text) ||
            containsJwt(text)
    }
}
