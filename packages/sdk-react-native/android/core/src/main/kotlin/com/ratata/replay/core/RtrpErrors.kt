package com.ratata.replay.core

/**
 * Canonical cross-language RTRP v1 error codes matching `docs/protocol.md` §4.6,
 * `crates/ratata-core/src/rtrp.rs`, `packages/replay-protocol/src/errors.ts`,
 * and `spec/rtrp-vectors/manifest.json`.
 */
enum class RtrpErrorCode(val code: String) {
    INVALID_MAGIC("invalid_magic"),
    UNSUPPORTED_VERSION("unsupported_version"),
    RESERVED_FLAG_BIT_SET("reserved_flag_bit_set"),
    INVALID_CAPTURE_MODE("invalid_capture_mode"),
    HEADER_TOO_SHORT("header_too_short"),
    HEADER_TOO_LONG("header_too_long"),
    INVALID_TIME_RANGE("invalid_time_range"),
    INVALID_PLATFORM("invalid_platform"),
    INVALID_ORIENTATION("invalid_orientation"),
    SDK_VERSION_TOO_LONG("sdk_version_too_long"),
    INVALID_UTF8("invalid_utf8"),
    UNCOMPRESSED_TOO_LARGE("uncompressed_too_large"),
    COMPRESSED_TOO_LARGE("compressed_too_large"),
    LENGTH_MISMATCH("length_mismatch"),
    TRUNCATED("truncated"),
    TRAILING_BYTES("trailing_bytes"),
    CRC_MISMATCH("crc_mismatch"),
    DECOMPRESSED_OVERFLOW("decompressed_overflow"),
    DECOMPRESSED_LENGTH_MISMATCH("decompressed_length_mismatch"),
    DECOMPRESSION_FAILED("decompression_failed"),
    COMPRESSION_FAILED("compression_failed"),
    VARINT_OVERFLOW("varint_overflow"),
    UNEXPECTED_EOF("unexpected_eof"),
    INTEGER_OUT_OF_RANGE("integer_out_of_range"),
    INVALID_ENUM_VALUE("invalid_enum_value"),
    COLLECTION_LIMIT_EXCEEDED("collection_limit_exceeded"),
    TRAILING_RECORD_BYTES("trailing_record_bytes"),
    PRIVACY_VIOLATION("privacy_violation"),
    RESERVED_DELTA_MASK_BIT_SET("reserved_delta_mask_bit_set"),
    INCONSISTENT_DELTA_FLAGS("inconsistent_delta_flags"),
    INVALID_TOUCH_SWIPE("invalid_touch_swipe"),
    INVALID_NDJSON("invalid_ndjson"),
    PAYLOAD_MODE_MISMATCH("payload_mode_mismatch");

    companion object {
        val ALL_CODES: List<String> = entries.map { it.code }
        private val byCode: Map<String, RtrpErrorCode> = entries.associateBy { it.code }

        fun fromCode(code: String): RtrpErrorCode? = byCode[code]
    }
}

/**
 * Typed protocol exception carrying one of the 33 canonical [RtrpErrorCode] values.
 */
class RtrpException(
    val errorCode: RtrpErrorCode,
    message: String,
    cause: Throwable? = null,
) : RuntimeException(message, cause) {
    val code: String get() = errorCode.code
}
