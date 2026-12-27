export const RTRP_ERROR_CODES = [
  'invalid_magic',
  'unsupported_version',
  'reserved_flag_bit_set',
  'invalid_capture_mode',
  'header_too_short',
  'header_too_long',
  'invalid_time_range',
  'invalid_platform',
  'invalid_orientation',
  'sdk_version_too_long',
  'invalid_utf8',
  'uncompressed_too_large',
  'compressed_too_large',
  'length_mismatch',
  'truncated',
  'trailing_bytes',
  'crc_mismatch',
  'decompressed_overflow',
  'decompressed_length_mismatch',
  'decompression_failed',
  'compression_failed',
  'varint_overflow',
  'unexpected_eof',
  'integer_out_of_range',
  'invalid_enum_value',
  'collection_limit_exceeded',
  'trailing_record_bytes',
  'privacy_violation',
  'reserved_delta_mask_bit_set',
  'inconsistent_delta_flags',
  'invalid_touch_swipe',
  'invalid_ndjson',
  'payload_mode_mismatch',
] as const

export type RtrpErrorCode = (typeof RTRP_ERROR_CODES)[number]

export class RtrpError extends Error {
  override readonly name = 'RtrpError'
  readonly code: RtrpErrorCode

  constructor(code: RtrpErrorCode, message: string) {
    super(message)
    this.code = code
  }
}
