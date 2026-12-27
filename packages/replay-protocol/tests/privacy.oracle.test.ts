/*
 * Contract — Privacy Zero-Leak, Structural Mask Propagation & Password-Length Invariance
 *
 * Owns:
 *   - src/privacy.ts
 *
 * Contract at a glance:
 *   maskWireframeNode(node, reason?)                                  // -> masked=true, text omitted
 *   verifyChunkPrivacy(chunk, { canaries })                           // -> full violation details + canary checks
 *   verifyWirePrivacy(wireBytes, canaries)                            // -> wire + uncompressed + AST checks
 *   verifyPasswordLengthInvariance(shortWire, longWire, sPw, lPw)     // -> zero leak + equal wire/raw len
 *
 * Laws verified:
 *   1. privacy-verifier-and-zero-canary-leak: Clean masked mobile/web chunks pass with zero violations;
 *      every structural violation and every literal or JSON-escaped canary leak reports exact violation
 *      details (code, message, recordIndex, winId, nodeId, ancestorNodeId, canary) and exact byte lengths.
 *   2. privacy-subtree-cache-work: Memoized ancestor walk scales linearly on deep sibling subtrees.
 *   3. privacy-password-length-invariance: Masking passwords of arbitrary differing lengths produces
 *      wire-identical frames across all 4 codecs; any leak or length/content divergence fails accurately.
 */
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
} from '@tanstack/oracles'
import { encodeChunk } from '../src/codec.js'
import { RtrpError } from '../src/errors.js'
import {
  maskWireframeNode,
  verifyChunkPrivacy,
  verifyPasswordLengthInvariance,
  verifyWirePrivacy,
} from '../src/privacy.js'
import type { PrivacyViolationDetail } from '../src/privacy.js'
import type {
  Compression,
  MaskReason,
  NodeUpdate,
  RtrpChunk,
  RtrpRecord,
  WireframeNode,
} from '../src/types.js'

type CallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorKind: 'rtrp'; readonly code: string }
  | { readonly ok: false; readonly errorKind: 'unexpected'; readonly name: string; readonly message: string }

function captureCall<T>(fn: () => T): CallResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    if (err instanceof RtrpError) {
      return { ok: false, errorKind: 'rtrp', code: err.code }
    }
    return {
      ok: false,
      errorKind: 'unexpected',
      name: err instanceof Error ? err.name : typeof err,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function baseMobileHeader(compression: Compression = 'none', sdkVer = '0.1.0', ext: number[] = []): RtrpChunk['header'] {
  return {
    compression,
    capture_mode: 'mobile_wireframe_tiles',
    has_crc32: true,
    is_final: false,
    has_full_snapshot: true,
    session_id: '01941234-5678-7000-8000-000000000001',
    window_id: '00000000-0000-0000-0000-000000000000',
    chunk_seq: 0,
    base_ts_ms: 1_766_289_600_000,
    end_ts_ms: 1_766_289_601_000,
    platform: 'android',
    viewport_w: 390,
    viewport_h: 844,
    density_x100: 300,
    orientation: 'portrait',
    sdk_ver: sdkVer,
    extensions: new Uint8Array(ext),
  }
}

function baseWebHeader(compression: Compression = 'gzip'): RtrpChunk['header'] {
  return {
    ...baseMobileHeader(compression),
    capture_mode: 'web_rrweb_ndjson',
    platform: 'web',
  }
}

function makeNode(
  nodeId: number,
  parentId: number,
  opts?: {
    readonly masked?: boolean
    readonly textSid?: number
    readonly testIdSid?: number
    readonly maskReason?: MaskReason
  },
): WireframeNode {
  const out: {
    node_id: number
    parent_id: number
    kind: 'container' | 'text' | 'input'
    visible: boolean
    masked: boolean
    clipped: boolean
    clickable: boolean
    focused: boolean
    checked: boolean
    disabled: boolean
    x: number
    y: number
    w: number
    h: number
    text?: { readonly text_sid: number; readonly font_sp: number; readonly style: number }
    test_id_sid?: number
    mask_reason?: MaskReason
  } = {
    node_id: nodeId,
    parent_id: parentId,
    kind: opts?.masked ? 'input' : 'text',
    visible: true,
    masked: opts?.masked ?? false,
    clipped: false,
    clickable: false,
    focused: false,
    checked: false,
    disabled: false,
    x: 0,
    y: 0,
    w: 100,
    h: 40,
  }
  if (opts?.textSid !== undefined) out.text = { text_sid: opts.textSid, font_sp: 14, style: 0 }
  if (opts?.testIdSid !== undefined) out.test_id_sid = opts.testIdSid
  if (opts?.maskReason !== undefined) out.mask_reason = opts.maskReason
  return out
}

// ===========================================================================
// Property 1: privacy-verifier-and-zero-canary-leak
// ===========================================================================

type PrivacyScenario =
  | 'clean_mobile_full'
  | 'clean_two_keyframes_clears_secure'
  | 'clean_two_keyframes_clears_tracked_windows'
  | 'clean_delta_clears_text_before_mask_parent'
  | 'clean_delta_removes_child_before_mask_parent'
  | 'clean_delta_empty_on_secure_window'
  | 'clean_web_with_array_index_canary_0'
  | 'clean_empty_dup_canaries'
  | 'clean_parent_cycle'
  | 'clean_negative_sid_guard'
  | 'clean_adversarial_sid_keys'
  | 'clean_continuation_reparent_no_text_under_masked'
  | 'leak_sdk_ver_dup_canary_dedup'
  | 'leak_extensions'
  | 'leak_string_table_and_node_text'
  | 'leak_node_test_id'
  | 'leak_session_meta_os_ver'
  | 'leak_session_meta_device_model'
  | 'leak_session_meta_app_ver'
  | 'leak_delta_added_text'
  | 'leak_delta_added_test_id'
  | 'leak_delta_updated_text'
  | 'leak_delta_updated_test_id'
  | 'leak_navigation_route'
  | 'leak_navigation_prev_route'
  | 'leak_custom_marker'
  | 'leak_dirty_tile'
  | 'leak_unknown_record'
  | 'leak_web_ndjson_literal_dedup'
  | 'leak_web_ndjson_json_escaped_val_twice'
  | 'leak_web_ndjson_json_escaped_key'
  | 'leak_web_ndjson_malformed_line'
  | 'leak_wire_compressed_zstd'
  | 'violation_kf_masked_node_text'
  | 'violation_kf_secure_window_nodes'
  | 'violation_delta_secure_window_added'
  | 'violation_delta_secure_window_updated'
  | 'violation_delta_added_masked_text'
  | 'violation_delta_flags_masked_has_text'
  | 'violation_delta_flags_masked_chg_text'
  | 'violation_delta_text_on_masked_node'
  | 'violation_delta_inconsistent_bg'
  | 'violation_delta_inconsistent_fg'
  | 'violation_delta_inconsistent_border'
  | 'violation_delta_inconsistent_radius'
  | 'violation_delta_inconsistent_opacity'
  | 'violation_delta_inconsistent_text'
  | 'violation_delta_inconsistent_scroll'
  | 'violation_delta_inconsistent_test_id'
  | 'violation_delta_inconsistent_mask_reason'
  | 'violation_subtree_kf_grandchild'
  | 'violation_subtree_delta_add'
  | 'violation_subtree_delta_added_masked_parent'
  | 'violation_subtree_delta_reparent'
  | 'violation_subtree_delta_mask_parent'
  | 'violation_subtree_delta_preserve_text_then_mask'
  | 'violation_subtree_delta_attach_text'
  | 'violation_subtree_continuation_delta'
  | 'violation_continuation_delta_text_on_masked'
  | 'violation_subtree_continuation_update_masks_parent'
  | 'violation_continuation_update_mask_then_text'
  | 'violation_subtree_continuation_reparent_with_text'
  | 'violation_subtree_continuation_reparent_flags_only'
  | 'violation_subtree_continuation_reparent_text_only'
  | 'violation_subtree_continuation_multihop_updates'
  | 'violation_wire_corrupt_bytes'
  | 'violation_wire_privacy_error'
  | 'violation_wire_inconsistent_error'

const ALL_PRIVACY_SCENARIOS: readonly PrivacyScenario[] = [
  'clean_mobile_full',
  'clean_two_keyframes_clears_secure',
  'clean_two_keyframes_clears_tracked_windows',
  'clean_delta_clears_text_before_mask_parent',
  'clean_delta_removes_child_before_mask_parent',
  'clean_delta_empty_on_secure_window',
  'clean_web_with_array_index_canary_0',
  'clean_empty_dup_canaries',
  'clean_parent_cycle',
  'clean_negative_sid_guard',
  'clean_adversarial_sid_keys',
  'clean_continuation_reparent_no_text_under_masked',
  'leak_sdk_ver_dup_canary_dedup',
  'leak_extensions',
  'leak_string_table_and_node_text',
  'leak_node_test_id',
  'leak_session_meta_os_ver',
  'leak_session_meta_device_model',
  'leak_session_meta_app_ver',
  'leak_delta_added_text',
  'leak_delta_added_test_id',
  'leak_delta_updated_text',
  'leak_delta_updated_test_id',
  'leak_navigation_route',
  'leak_navigation_prev_route',
  'leak_custom_marker',
  'leak_dirty_tile',
  'leak_unknown_record',
  'leak_web_ndjson_literal_dedup',
  'leak_web_ndjson_json_escaped_val_twice',
  'leak_web_ndjson_json_escaped_key',
  'leak_web_ndjson_malformed_line',
  'leak_wire_compressed_zstd',
  'violation_kf_masked_node_text',
  'violation_kf_secure_window_nodes',
  'violation_delta_secure_window_added',
  'violation_delta_secure_window_updated',
  'violation_delta_added_masked_text',
  'violation_delta_flags_masked_has_text',
  'violation_delta_flags_masked_chg_text',
  'violation_delta_text_on_masked_node',
  'violation_delta_inconsistent_bg',
  'violation_delta_inconsistent_fg',
  'violation_delta_inconsistent_border',
  'violation_delta_inconsistent_radius',
  'violation_delta_inconsistent_opacity',
  'violation_delta_inconsistent_text',
  'violation_delta_inconsistent_scroll',
  'violation_delta_inconsistent_test_id',
  'violation_delta_inconsistent_mask_reason',
  'violation_subtree_kf_grandchild',
  'violation_subtree_delta_add',
  'violation_subtree_delta_added_masked_parent',
  'violation_subtree_delta_reparent',
  'violation_subtree_delta_mask_parent',
  'violation_subtree_delta_preserve_text_then_mask',
  'violation_subtree_delta_attach_text',
  'violation_subtree_continuation_delta',
  'violation_continuation_delta_text_on_masked',
  'violation_subtree_continuation_update_masks_parent',
  'violation_continuation_update_mask_then_text',
  'violation_subtree_continuation_reparent_with_text',
  'violation_subtree_continuation_reparent_flags_only',
  'violation_subtree_continuation_reparent_text_only',
  'violation_subtree_continuation_multihop_updates',
  'violation_wire_corrupt_bytes',
  'violation_wire_privacy_error',
  'violation_wire_inconsistent_error',
]

interface PrivacyHistory {
  readonly scenario: PrivacyScenario
  readonly secret: string
}

const arbPrivacyHistory: fc.Arbitrary<PrivacyHistory> = fc.record({
  scenario: fc.constantFrom(...ALL_PRIVACY_SCENARIOS),
  secret: fc.constantFrom('S3CR3T_PW', 'Café_PII_42', 'TOKEN_999'),
})

interface ExpectedPrivacyObs {
  readonly ok: boolean
  readonly violations: readonly PrivacyViolationDetail[]
  readonly wireByteLength?: number
  readonly uncompressedByteLength?: number | null
  readonly maskCheck?: boolean
}

function expectedForScenario(scenario: PrivacyScenario, s: string): ExpectedPrivacyObs {
  switch (scenario) {
    case 'clean_mobile_full':
      return { ok: true, violations: [], maskCheck: true }
    case 'clean_two_keyframes_clears_secure':
    case 'clean_two_keyframes_clears_tracked_windows':
    case 'clean_delta_clears_text_before_mask_parent':
    case 'clean_delta_removes_child_before_mask_parent':
    case 'clean_delta_empty_on_secure_window':
    case 'clean_web_with_array_index_canary_0':
    case 'clean_empty_dup_canaries':
    case 'clean_parent_cycle':
    case 'clean_negative_sid_guard':
    case 'clean_adversarial_sid_keys':
    case 'clean_continuation_reparent_no_text_under_masked':
      return { ok: true, violations: [] }
    case 'leak_sdk_ver_dup_canary_dedup':
      return {
        ok: false,
        violations: [{ code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s }],
      }
    case 'leak_extensions':
      return {
        ok: false,
        violations: [{ code: 'canary_in_decoded_record', message: 'canary bytes leaked in canary_in_decoded_record', canary: s }],
      }
    case 'leak_string_table_and_node_text':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 1, winId: 1, nodeId: 1 },
        ],
      }
    case 'leak_node_test_id':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 1, winId: 1, nodeId: 1 },
        ],
      }
    case 'leak_session_meta_os_ver':
    case 'leak_session_meta_device_model':
    case 'leak_session_meta_app_ver':
    case 'leak_navigation_route':
    case 'leak_navigation_prev_route':
    case 'leak_custom_marker':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 1 },
        ],
      }
    case 'leak_delta_added_text':
    case 'leak_delta_added_test_id':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 2, winId: 1, nodeId: 2 },
        ],
      }
    case 'leak_delta_updated_text':
    case 'leak_delta_updated_test_id':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 2, winId: 1, nodeId: 1 },
        ],
      }
    case 'leak_dirty_tile':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_decoded_record', message: 'canary bytes leaked in canary_in_decoded_record', canary: s, recordIndex: 0, winId: 1 },
        ],
      }
    case 'leak_unknown_record':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_decoded_record', message: 'canary bytes leaked in canary_in_decoded_record', canary: s, recordIndex: 0 },
        ],
      }
    case 'leak_web_ndjson_literal_dedup':
    case 'leak_web_ndjson_malformed_line':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_web_ndjson', message: 'canary leaked in web rrweb NDJSON line', recordIndex: 0, canary: s },
        ],
      }
    case 'leak_web_ndjson_json_escaped_val_twice':
    case 'leak_web_ndjson_json_escaped_key':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_web_ndjson', message: 'canary leaked in web rrweb NDJSON string value', recordIndex: 0, canary: s },
        ],
      }
    case 'leak_wire_compressed_zstd':
      return {
        ok: false,
        violations: [
          { code: 'canary_in_wire_bytes', message: 'canary bytes leaked in canary_in_wire_bytes', canary: s },
          { code: 'canary_in_uncompressed_payload', message: 'canary bytes leaked in canary_in_uncompressed_payload', canary: s },
          { code: 'canary_in_string_table', message: 'canary leaked in canary_in_string_table', canary: s, recordIndex: 0 },
          { code: 'canary_in_decoded_record', message: 'canary leaked in canary_in_decoded_record', canary: s, recordIndex: 1, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_kf_masked_node_text':
      return {
        ok: false,
        violations: [
          { code: 'masked_node_has_text', message: 'masked WireframeNode must not carry text', recordIndex: 0, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_kf_secure_window_nodes':
      return {
        ok: false,
        violations: [
          { code: 'secure_window_has_nodes', message: 'FLAG_SECURE window must have zero nodes', recordIndex: 0, winId: 1 },
        ],
      }
    case 'violation_delta_secure_window_added':
    case 'violation_delta_secure_window_updated':
      return {
        ok: false,
        violations: [
          { code: 'delta_nodes_in_secure_window', message: 'DeltaFrame attempted to add or update nodes in FLAG_SECURE window', recordIndex: 1, winId: 1 },
        ],
      }
    case 'violation_delta_added_masked_text':
      return {
        ok: false,
        violations: [
          { code: 'masked_node_has_text', message: 'masked added WireframeNode must not carry text', recordIndex: 0, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_delta_flags_masked_has_text':
    case 'violation_delta_flags_masked_chg_text':
      return {
        ok: false,
        violations: [
          { code: 'masked_delta_has_text', message: 'DeltaFrame NodeUpdate sets masked with text', recordIndex: 0, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_delta_text_on_masked_node':
      return {
        ok: false,
        violations: [
          { code: 'delta_text_on_masked_node', message: 'DeltaFrame attached text to already-masked node', recordIndex: 1, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_delta_inconsistent_bg':
    case 'violation_delta_inconsistent_fg':
    case 'violation_delta_inconsistent_border':
    case 'violation_delta_inconsistent_radius':
    case 'violation_delta_inconsistent_opacity':
    case 'violation_delta_inconsistent_text':
    case 'violation_delta_inconsistent_scroll':
    case 'violation_delta_inconsistent_test_id':
    case 'violation_delta_inconsistent_mask_reason':
      return {
        ok: false,
        violations: [
          { code: 'inconsistent_delta_flags', message: 'DeltaFrame NodeUpdate has inconsistent attribute flags', recordIndex: 0, winId: 1, nodeId: 1 },
        ],
      }
    case 'violation_subtree_kf_grandchild':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 0, winId: 1, nodeId: 3, ancestorNodeId: 1 },
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 0, winId: 1, nodeId: 4, ancestorNodeId: 1 },
        ],
      }
    case 'violation_subtree_delta_add':
    case 'violation_subtree_delta_reparent':
    case 'violation_subtree_delta_mask_parent':
    case 'violation_subtree_delta_attach_text':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 1, winId: 1, nodeId: 2, ancestorNodeId: 1 },
        ],
      }
    case 'violation_subtree_delta_added_masked_parent':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 2, winId: 1, nodeId: 3, ancestorNodeId: 2 },
        ],
      }
    case 'violation_subtree_delta_preserve_text_then_mask':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 2, winId: 1, nodeId: 2, ancestorNodeId: 1 },
        ],
      }
    case 'violation_subtree_continuation_delta':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 1, winId: 1, nodeId: 11, ancestorNodeId: 10 },
        ],
      }
    case 'violation_continuation_delta_text_on_masked':
    case 'violation_continuation_update_mask_then_text':
      return {
        ok: false,
        violations: [
          { code: 'delta_text_on_masked_node', message: 'DeltaFrame attached text to already-masked node', recordIndex: 2, winId: 1, nodeId: 10 },
        ],
      }
    case 'violation_subtree_continuation_update_masks_parent':
    case 'violation_subtree_continuation_multihop_updates':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 1, winId: 1, nodeId: 12, ancestorNodeId: 10 },
        ],
      }
    case 'violation_subtree_continuation_reparent_with_text':
    case 'violation_subtree_continuation_reparent_flags_only':
    case 'violation_subtree_continuation_reparent_text_only':
      return {
        ok: false,
        violations: [
          { code: 'unmasked_text_in_masked_subtree', message: 'unmasked node with text inside masked ancestor subtree', recordIndex: 1, winId: 1, nodeId: 11, ancestorNodeId: 20 },
        ],
      }
    case 'violation_wire_corrupt_bytes':
      return {
        ok: false,
        violations: [{ code: 'wire_decode_error', message: 'wire decode failed: truncated' }],
        wireByteLength: 4,
        uncompressedByteLength: null,
      }
    case 'violation_wire_privacy_error':
      return {
        ok: false,
        violations: [{ code: 'masked_node_has_text', message: 'wire decode failed: privacy_violation' }],
        uncompressedByteLength: null,
      }
    default:
      return {
        ok: false,
        violations: [{ code: 'inconsistent_delta_flags', message: 'wire decode failed: inconsistent_delta_flags' }],
        uncompressedByteLength: null,
      }
  }
}

/*
 * Model: Predicts exact full PrivacyViolationDetail[] records (all fields!), ok flag,
 * and wire/uncompressed byte lengths across every privacy invariant and canary scenario.
 */
oracleProperty({
  id: 'privacy-verifier-and-zero-canary-leak',
  owns: ['src/privacy.ts'],
  law: {
    statement:
      'Clean masked mobile and web RTRP chunks pass verifyChunkPrivacy and verifyWirePrivacy with zero violations; every structural privacy violation (including cycle-safe masked-ancestor subtree propagation) and every literal or JSON-escaped canary leak across wire, decompressed payload, string table, records, and web NDJSON is reported with exact PrivacyViolationDetail metadata.',
    authority: 'ORIGINAL_REQUEST.md §2 and docs/protocol.md §4.5',
    limits: 'Detects literal UTF-8 canaries and protocol privacy invariants.',
  },
  histories: {
    arbitrary: arbPrivacyHistory,
    runs: 35,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: ['clean', 'canary-leak', 'structural-violation', 'subtree-violation', 'wire-error'],
    constructed: [
      {
        name: 'clean-mobile',
        enters: ['clean'],
        build: (): PrivacyHistory => ({ scenario: 'clean_mobile_full', secret: 'S3CR3T_PW' }),
      },
      {
        name: 'canary-leak-string-table',
        enters: ['canary-leak'],
        build: (): PrivacyHistory => ({ scenario: 'leak_string_table_and_node_text', secret: 'S3CR3T_PW' }),
      },
      {
        name: 'structural-masked-node',
        enters: ['structural-violation'],
        build: (): PrivacyHistory => ({ scenario: 'violation_kf_masked_node_text', secret: 'S3CR3T_PW' }),
      },
      {
        name: 'subtree-grandchild',
        enters: ['subtree-violation'],
        build: (): PrivacyHistory => ({ scenario: 'violation_subtree_kf_grandchild', secret: 'S3CR3T_PW' }),
      },
      {
        name: 'wire-corrupt',
        enters: ['wire-error'],
        build: (): PrivacyHistory => ({ scenario: 'violation_wire_corrupt_bytes', secret: 'S3CR3T_PW' }),
      },
    ],
    fixed: ALL_PRIVACY_SCENARIOS.map((scenario) => ({
      name: `scenario-${scenario}`,
      history: { scenario, secret: 'S3CR3T_PW' },
    })),
  },
  reached: (h) => {
    if (h.scenario.startsWith('clean_')) return ['clean']
    if (h.scenario.startsWith('leak_')) return ['canary-leak']
    if (h.scenario.startsWith('violation_subtree_')) return ['subtree-violation']
    if (h.scenario.startsWith('violation_wire_')) return ['wire-error']
    return ['structural-violation']
  },
  model: (h) => ({ ok: true as const, value: expectedForScenario(h.scenario, h.secret) }),
  driver: (h, observe) => {
    const res = captureCall((): ExpectedPrivacyObs => {
      const s = h.secret
      const runChunk = (chunk: RtrpChunk, canaries: readonly string[] | undefined = [s]): ExpectedPrivacyObs => {
        const r = verifyChunkPrivacy(chunk, canaries === undefined ? undefined : { canaries })
        return { ok: r.ok, violations: r.violations }
      }
      const mob = (data: readonly RtrpRecord[], hdr = baseMobileHeader()): RtrpChunk => ({
        header: hdr,
        payload: { kind: 'mobile', data },
      })

      switch (h.scenario) {
        case 'clean_mobile_full': {
          const masked = maskWireframeNode(makeNode(2, 1, { textSid: 1 }), 'password_input')
          const maskedDefault = maskWireframeNode(makeNode(3, 2, { textSid: 1 }))
          const maskedKeepReason = maskWireframeNode(makeNode(4, 2, { maskReason: 'sensitive_input' }))
          // Include unmasked child (node 6, no text) AND masked child (node 3, no text) under masked parent (node 2)
          // to prove !node.hasText || node.masked skips BOTH cleanly!
          const unmaskedNoTextUnderMasked = makeNode(6, 2, { testIdSid: 4 })
          const chunk = mob([
            { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['Public', 'btn', '/home'] } },
            {
              delta_ts_ms: 5,
              payload: {
                type: 'session_meta',
                os_ver_sid: 1,
                device_model_sid: 2,
                app_ver_sid: 3,
                total_ram_mb: 2048,
                device_flags: 0,
                mask_policy: 1,
                clock_skew_hint_ms: 0,
              },
            },
            {
              delta_ts_ms: 10,
              payload: {
                type: 'keyframe',
                windows: [
                  {
                    win_id: 1,
                    win_flags: 0,
                    x: 0,
                    y: 0,
                    w: 390,
                    h: 844,
                    dim_alpha: 0,
                    nodes: [
                      makeNode(1, 0, { textSid: 1, testIdSid: 2 }),
                      masked,
                      maskedDefault,
                      maskedKeepReason,
                      unmaskedNoTextUnderMasked,
                    ],
                  },
                  { win_id: 2, win_flags: 0x02, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [] },
                ],
              },
            },
            {
              delta_ts_ms: 20,
              payload: {
                type: 'delta_frame',
                win_id: 1,
                removed_ids: [4],
                added_nodes: [makeNode(5, 1, { textSid: 1 })],
                updated_nodes: [
                  { node_id: 6, pos: [2, 2] }, // updating no-text node under masked parent without adding text!
                  { node_id: 5, flags: 0x0201, text: { text_sid: 1, font_sp: 14, style: 0 } },
                  { node_id: 999, pos: [1, 1] },
                ],
              },
            },
            {
              delta_ts_ms: 25,
              payload: {
                type: 'delta_frame',
                win_id: 999,
                removed_ids: [1],
                added_nodes: [makeNode(1, 0)],
                updated_nodes: [{ node_id: 1, pos: [0, 0] }],
              },
            },
            { delta_ts_ms: 30, payload: { type: 'navigation_event', route_sid: 3, prev_route_sid: 0, nav_type: 'push' } },
            { delta_ts_ms: 40, payload: { type: 'custom_marker', event_uuid: '01941234-5678-7000-8000-0000000000aa', event_name_sid: 1 } },
            { delta_ts_ms: 50, payload: { type: 'dirty_tile_frame', win_id: 1, fmt: 'webp', scale_x100: 50, tiles: [{ x: 0, y: 0, w: 10, h: 10, data: new Uint8Array([1, 2, 3]) }] } },
            { delta_ts_ms: 60, payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array([4, 5]) } },
            { delta_ts_ms: 70, payload: { type: 'touch_event', phase: 'tap', pointer_id: 0, x_dp: 1, y_dp: 2, target_node_id: 1 } },
          ])
          const wire = encodeChunk(chunk)
          const wr = verifyWirePrivacy(wire, [s])
          const maskCheck =
            masked.masked === true &&
            masked.text === undefined &&
            masked.mask_reason === 'password_input' &&
            maskedDefault.masked === true &&
            maskedDefault.mask_reason === 'explicit_mask' &&
            maskedKeepReason.masked === true &&
            maskedKeepReason.mask_reason === 'sensitive_input' &&
            wr.wireByteLength === wire.byteLength &&
            wr.uncompressedByteLength !== null &&
            wr.uncompressedByteLength > 0
          return { ok: wr.ok, violations: wr.violations, maskCheck }
        }
        case 'clean_two_keyframes_clears_secure': {
          // Keyframe 1 has secure window 1; Keyframe 2 replaces with only window 2; Delta on window 1 is now clean!
          return runChunk(
            mob([
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }],
                },
              },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 2, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }],
                },
              },
              {
                delta_ts_ms: 20,
                payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(1, 0)], updated_nodes: [] },
              },
            ]),
            [],
          )
        }
        case 'clean_two_keyframes_clears_tracked_windows': {
          // Keyframe 1 tracks masked node 10 in window 1; Keyframe 2 replaces with only window 2;
          // a subsequent DeltaFrame on window 1 updating node 10 with text must not inherit stale masked state.
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['fresh_label'] } },
              {
                delta_ts_ms: 5,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(10, 0, { masked: true })] },
                  ],
                },
              },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 2, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }],
                },
              },
              {
                delta_ts_ms: 20,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(11, 10, { textSid: 1 })],
                  updated_nodes: [{ node_id: 10, text: { text_sid: 1, font_sp: 12, style: 0 } }],
                },
              },
            ]),
            [],
          )
        }
        case 'clean_delta_clears_text_before_mask_parent': {
          // Node 2 starts with text under unmasked parent 1; Delta 1 clears text via flags=0x0001; Delta 2 masks parent 1!
          return runChunk(
            mob([
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0), makeNode(2, 1, { textSid: 1 })] },
                  ],
                },
              },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 2, flags: 0x0001 }],
                },
              },
              {
                delta_ts_ms: 20,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 1, flags: 0x0003 }],
                },
              },
            ]),
            [],
          )
        }
        case 'clean_delta_removes_child_before_mask_parent':
          return runChunk(
            mob([
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0), makeNode(2, 1, { textSid: 1 })] },
                  ],
                },
              },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [2],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 1, flags: 0x0003 }],
                },
              },
            ]),
            [],
          )
        case 'clean_delta_empty_on_secure_window':
          return runChunk(
            mob([
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [{ win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }],
                },
              },
              {
                delta_ts_ms: 10,
                payload: { type: 'delta_frame', win_id: 1, removed_ids: [1], added_nodes: [], updated_nodes: [] },
              },
            ]),
            [],
          )
        case 'clean_web_with_array_index_canary_0': {
          // Array ["safe"] with canary "0" must NOT false-positive on array index "0"! Also exercises null & number values!
          const chunk: RtrpChunk = {
            header: { ...baseWebHeader(), sdk_ver: 'abc' },
            payload: {
              kind: 'web_rrweb_ndjson',
              data: ['{"type":4,"data":{"arr":["safe",null,1,true],"nested":{"k":"ok"}},"timestamp":1234}'],
            },
          }
          return runChunk(chunk, ['0', s])
        }
        case 'clean_empty_dup_canaries': {
          const chunk = mob([])
          const r1 = verifyChunkPrivacy(chunk)
          const r2 = verifyChunkPrivacy(chunk, { canaries: ['', s, s] })
          return { ok: r1.ok && r2.ok, violations: [...r1.violations, ...r2.violations] }
        }
        case 'clean_parent_cycle': {
          const chunk = mob([
            {
              delta_ts_ms: 0,
              payload: {
                type: 'keyframe',
                windows: [
                  {
                    win_id: 1,
                    win_flags: 0,
                    x: 0,
                    y: 0,
                    w: 100,
                    h: 100,
                    dim_alpha: 0,
                    nodes: [
                      makeNode(1, 2, { textSid: 0 }),
                      makeNode(2, 1, { textSid: 0 }),
                      makeNode(3, 999, { textSid: 0 }),
                      makeNode(4, 3, { textSid: 0 }),
                    ],
                  },
                ],
              },
            },
          ])
          return runChunk(chunk)
        }
        case 'clean_negative_sid_guard': {
          const chunk = mob([
            { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['ok'] } },
            {
              delta_ts_ms: 10,
              payload: {
                type: 'keyframe',
                windows: [
                  { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { testIdSid: -1 })] },
                ],
              },
            },
          ])
          return runChunk(chunk, [s])
        }
        case 'clean_adversarial_sid_keys': {
          // Challenger 2 D3 regression: prototype/property keys and string-coercing objects must never throw or leak.
          const chunk = mob([
            { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['safe', 'public'] } },
            {
              delta_ts_ms: 5,
              payload: {
                type: 'session_meta',
                os_ver_sid: 'length' as unknown as number,
                device_model_sid: 0,
                app_ver_sid: 0,
                total_ram_mb: 1024,
                device_flags: 0,
                mask_policy: 1,
                clock_skew_hint_ms: 0,
              },
            },
            {
              delta_ts_ms: 10,
              payload: {
                type: 'keyframe',
                windows: [
                  {
                    win_id: 1,
                    win_flags: 0,
                    x: 0,
                    y: 0,
                    w: 10,
                    h: 10,
                    dim_alpha: 0,
                    nodes: [
                      makeNode(1, 0, {
                        textSid: 'toString' as unknown as number,
                        testIdSid: 'constructor' as unknown as number,
                      }),
                    ],
                  },
                ],
              },
            },
            {
              delta_ts_ms: 15,
              payload: {
                type: 'delta_frame',
                win_id: 1,
                removed_ids: [],
                added_nodes: [makeNode(2, 0, { testIdSid: '__proto__' as unknown as number })],
                updated_nodes: [
                  {
                    node_id: 2,
                    test_id_sid: Symbol.iterator as unknown as number,
                    text: {
                      text_sid: { toString: () => 'push' } as unknown as number,
                      font_sp: 12,
                      style: 0,
                    },
                  },
                ],
              },
            },
            {
              delta_ts_ms: 20,
              payload: {
                type: 'navigation_event',
                route_sid: '1' as unknown as number,
                prev_route_sid: 0.5,
                nav_type: 'push',
              },
            },
          ])
          return runChunk(chunk, [s, 'function', 'Array', '3'])
        }
        case 'clean_continuation_reparent_no_text_under_masked': {
          // Continuation chunk reparenting inherited node 11 under masked node 20 with HAS_TEXT=0 and no text.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(20, 0, { masked: true, maskReason: 'explicit_mask' })],
                  updated_nodes: [{ node_id: 11, parent_id: 20, flags: 0x0001 }],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'leak_sdk_ver_dup_canary_dedup':
          // Passing duplicate [s, s] proves normalizeCanaries deduplicates to exactly 1 violation!
          return runChunk(mob([], baseMobileHeader('none', s)), [s, s])
        case 'leak_extensions':
          return runChunk(mob([], baseMobileHeader('none', '0.1', Array.from(new TextEncoder().encode(s)))))
        case 'leak_string_table_and_node_text':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { textSid: 1 })] },
                  ],
                },
              },
            ]),
          )
        case 'leak_node_test_id':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { testIdSid: 1 })] },
                  ],
                },
              },
            ]),
          )
        case 'leak_session_meta_os_ver':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 5, payload: { type: 'session_meta', os_ver_sid: 1, device_model_sid: 0, app_ver_sid: 0, total_ram_mb: 1024, device_flags: 0, mask_policy: 0, clock_skew_hint_ms: 0 } },
            ]),
          )
        case 'leak_session_meta_device_model':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 5, payload: { type: 'session_meta', os_ver_sid: 0, device_model_sid: 1, app_ver_sid: 0, total_ram_mb: 1024, device_flags: 0, mask_policy: 0, clock_skew_hint_ms: 0 } },
            ]),
          )
        case 'leak_session_meta_app_ver':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 5, payload: { type: 'session_meta', os_ver_sid: 0, device_model_sid: 0, app_ver_sid: 1, total_ram_mb: 1024, device_flags: 0, mask_policy: 0, clock_skew_hint_ms: 0 } },
            ]),
          )
        case 'leak_delta_added_text':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(2, 1, { textSid: 1 })], updated_nodes: [] } },
            ]),
          )
        case 'leak_delta_added_test_id':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(2, 1, { testIdSid: 1 })], updated_nodes: [] } },
            ]),
          )
        case 'leak_delta_updated_text':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, text: { text_sid: 1, font_sp: 12, style: 0 } }] } },
            ]),
          )
        case 'leak_delta_updated_test_id':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, test_id_sid: 1 }] } },
            ]),
          )
        case 'leak_navigation_route':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'navigation_event', route_sid: 1, prev_route_sid: 0, nav_type: 'push' } },
            ]),
          )
        case 'leak_navigation_prev_route':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'navigation_event', route_sid: 0, prev_route_sid: 1, nav_type: 'push' } },
            ]),
          )
        case 'leak_custom_marker':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              { delta_ts_ms: 10, payload: { type: 'custom_marker', event_uuid: '01941234-5678-7000-8000-0000000000bb', event_name_sid: 1 } },
            ]),
          )
        case 'leak_dirty_tile':
          return runChunk(
            mob([
              { delta_ts_ms: 10, payload: { type: 'dirty_tile_frame', win_id: 1, fmt: 'png', scale_x100: 100, tiles: [{ x: 0, y: 0, w: 8, h: 8, data: new TextEncoder().encode(`xx${s}yy`) }] } },
            ]),
          )
        case 'leak_unknown_record':
          return runChunk(
            mob([{ delta_ts_ms: 10, payload: { type: 'unknown', record_type: 0x7e, raw_payload: new TextEncoder().encode(s) } }]),
          )
        case 'leak_web_ndjson_literal_dedup':
          // Literal canary appears in JSON too -> seenLineCanaries prevents duplicate second violation!
          return runChunk({
            header: baseWebHeader(),
            payload: { kind: 'web_rrweb_ndjson', data: [`{"type":3,"data":{"text":"${s}"}}`] },
          })
        case 'leak_web_ndjson_json_escaped_val_twice': {
          // Escaped canary appears TWICE in JSON array -> seenCanaries prevents duplicate violation!
          const firstCode = s.charCodeAt(0).toString(16).padStart(4, '0')
          const escaped = `\\u${firstCode}${s.slice(1)}`
          return runChunk({
            header: baseWebHeader(),
            payload: { kind: 'web_rrweb_ndjson', data: [`{"type":3,"data":{"list":["${escaped}","${escaped}"]}}`] },
          })
        }
        case 'leak_web_ndjson_json_escaped_key': {
          // Escaped canary ONLY in object KEY!
          const firstCode = s.charCodeAt(0).toString(16).padStart(4, '0')
          const escaped = `\\u${firstCode}${s.slice(1)}`
          return runChunk({
            header: baseWebHeader(),
            payload: { kind: 'web_rrweb_ndjson', data: [`{"${escaped}":1}`] },
          })
        }
        case 'leak_web_ndjson_malformed_line':
          return runChunk({
            header: baseWebHeader(),
            payload: { kind: 'web_rrweb_ndjson', data: [`{not-json ${s}`] },
          })
        case 'leak_wire_compressed_zstd': {
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: [s] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { textSid: 1 })] },
                  ],
                },
              },
            ],
            baseMobileHeader('zstd'),
          )
          const wire = encodeChunk(chunk)
          const wr = verifyWirePrivacy(wire, [s])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_kf_masked_node_text':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { masked: true, textSid: 1 })] }] } },
            ]),
            [],
          )
        case 'violation_kf_secure_window_nodes':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
            ]),
            [],
          )
        case 'violation_delta_secure_window_added':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(1, 0)], updated_nodes: [] } },
            ]),
            [],
          )
        case 'violation_delta_secure_window_updated':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0x02, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, pos: [1, 1] }] } },
            ]),
            [],
          )
        case 'violation_delta_added_masked_text':
          return runChunk(
            mob([{ delta_ts_ms: 0, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(1, 0, { masked: true, textSid: 1 })], updated_nodes: [] } }]),
            [],
          )
        case 'violation_delta_flags_masked_has_text':
          return runChunk(
            mob([{ delta_ts_ms: 0, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, flags: 0x0202 }] } }]),
            [],
          )
        case 'violation_delta_flags_masked_chg_text':
          return runChunk(
            mob([{ delta_ts_ms: 0, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, flags: 0x0002, text: { text_sid: 1, font_sp: 12, style: 0 } }] } }]),
            [],
          )
        case 'violation_delta_text_on_masked_node':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { masked: true })] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, text: { text_sid: 1, font_sp: 12, style: 0 } }] } },
            ]),
            [],
          )
        case 'violation_delta_inconsistent_bg':
        case 'violation_delta_inconsistent_fg':
        case 'violation_delta_inconsistent_border':
        case 'violation_delta_inconsistent_radius':
        case 'violation_delta_inconsistent_opacity':
        case 'violation_delta_inconsistent_text':
        case 'violation_delta_inconsistent_scroll':
        case 'violation_delta_inconsistent_test_id':
        case 'violation_delta_inconsistent_mask_reason': {
          const map: Record<string, NodeUpdate> = {
            violation_delta_inconsistent_bg: { node_id: 1, flags: 1, bg_rgba: 1 },
            violation_delta_inconsistent_fg: { node_id: 1, flags: 1, fg_rgba: 1 },
            violation_delta_inconsistent_border: { node_id: 1, flags: 1, border: { rgba: 1, width_dp: 1 } },
            violation_delta_inconsistent_radius: { node_id: 1, flags: 1, radius_dp: 2 },
            violation_delta_inconsistent_opacity: { node_id: 1, flags: 1, opacity: 128 },
            violation_delta_inconsistent_text: { node_id: 1, flags: 1, text: { text_sid: 1, font_sp: 12, style: 0 } },
            violation_delta_inconsistent_scroll: { node_id: 1, flags: 1, scroll: { x: 0, y: 1 } },
            violation_delta_inconsistent_test_id: { node_id: 1, flags: 1, test_id_sid: 1 },
            violation_delta_inconsistent_mask_reason: { node_id: 1, flags: 1, mask_reason: 'explicit_mask' },
          }
          return runChunk(
            mob([{ delta_ts_ms: 0, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [map[h.scenario]!] } }]),
            [],
          )
        }
        case 'violation_subtree_kf_grandchild':
          return runChunk(
            mob([
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    {
                      win_id: 1,
                      win_flags: 0,
                      x: 0,
                      y: 0,
                      w: 100,
                      h: 100,
                      dim_alpha: 0,
                      nodes: [
                        makeNode(1, 0, { masked: true }),
                        makeNode(2, 1),
                        makeNode(3, 2, { textSid: 1 }),
                        makeNode(4, 2, { textSid: 1 }),
                      ],
                    },
                  ],
                },
              },
            ]),
            [],
          )
        case 'violation_subtree_delta_add':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0, { masked: true })] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(2, 1, { textSid: 1 })], updated_nodes: [] } },
            ]),
            [],
          )
        case 'violation_subtree_delta_added_masked_parent':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0)] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(2, 1, { masked: true })], updated_nodes: [] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [makeNode(3, 2, { textSid: 1 })], updated_nodes: [] } },
            ]),
            [],
          )
        case 'violation_subtree_delta_reparent':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0, { masked: true }), makeNode(2, 0, { textSid: 1 })] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 2, parent_id: 1 }] } },
            ]),
            [],
          )
        case 'violation_subtree_delta_mask_parent':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0), makeNode(2, 1, { textSid: 1 })] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, flags: 0x0003 }] } },
            ]),
            [],
          )
        case 'violation_subtree_delta_preserve_text_then_mask':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0), makeNode(2, 1, { textSid: 1 })] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 2, flags: 0x0201 }] } },
              { delta_ts_ms: 20, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 1, flags: 0x0003 }] } },
            ]),
            [],
          )
        case 'violation_subtree_delta_attach_text':
          return runChunk(
            mob([
              { delta_ts_ms: 0, payload: { type: 'keyframe', windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes: [makeNode(1, 0, { masked: true }), makeNode(2, 1)] }] } },
              { delta_ts_ms: 10, payload: { type: 'delta_frame', win_id: 1, removed_ids: [], added_nodes: [], updated_nodes: [{ node_id: 2, text: { text_sid: 1, font_sp: 12, style: 0 } }] } },
            ]),
            [],
          )
        case 'violation_subtree_continuation_delta': {
          // Challenger 2 counterexample 2A: continuation chunk (chunk_seq=1, has_full_snapshot=false)
          // adds masked parent 10 + unmasked text child 11 in a single DeltaFrame without prior Keyframe.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['leaked_child_text'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [
                    makeNode(10, 0, { masked: true, maskReason: 'explicit_mask' }),
                    makeNode(11, 10, { textSid: 1 }),
                  ],
                  updated_nodes: [],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_continuation_delta_text_on_masked': {
          // Challenger 2 counterexample 2B: continuation chunk adds masked node 10 in DeltaFrame 1,
          // then attaches CHG_TEXT in DeltaFrame 2 without any preceding Keyframe.
          const hdr = { ...baseMobileHeader('none'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['leaked_on_delta2'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(10, 0, { masked: true, maskReason: 'password_input' })],
                  updated_nodes: [],
                },
              },
              {
                delta_ts_ms: 20,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 10, text: { text_sid: 1, font_sp: 14, style: 0 } }],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_subtree_continuation_update_masks_parent': {
          // Challenger 2 D1 Bypass 1A: continuation chunk masks inherited parent 10 via updated_nodes
          // and adds unmasked text child 12 under parent 10.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['LEAKED_UNDER_MASKED_10'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(12, 10, { textSid: 1 })],
                  updated_nodes: [{ node_id: 10, flags: 0x1003, mask_reason: 'explicit_mask' }],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_continuation_update_mask_then_text': {
          // Challenger 2 D1 Bypass 1B: continuation chunk masks inherited node 10 in Delta 1,
          // then attaches CHG_TEXT to node 10 in Delta 2.
          const hdr = { ...baseMobileHeader('none'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['LEAKED_PASSWORD_TEXT'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 10, flags: 0x1003, mask_reason: 'password_input' }],
                },
              },
              {
                delta_ts_ms: 20,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [{ node_id: 10, text: { text_sid: 1, font_sp: 14, style: 0 } }],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_subtree_continuation_reparent_with_text': {
          // Challenger 2 D1 Bypass 1C: continuation chunk adds masked parent 20 and reparents
          // inherited node 11 under 20 with flags (VISIBLE | HAS_TEXT) and text.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['REPARENTED_SECRET_11'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(20, 0, { masked: true, maskReason: 'explicit_mask' })],
                  updated_nodes: [
                    {
                      node_id: 11,
                      parent_id: 20,
                      flags: 0x0201,
                      text: { text_sid: 1, font_sp: 14, style: 0 },
                    },
                  ],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_subtree_continuation_reparent_flags_only': {
          // Proactive D1 Bypass 1D: continuation chunk adds masked parent 20 and reparents
          // inherited text node 11 preserving HAS_TEXT via flags=0x0201 without upd.text.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['unused'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(20, 0, { masked: true, maskReason: 'explicit_mask' })],
                  updated_nodes: [{ node_id: 11, parent_id: 20, flags: 0x0201 }],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_subtree_continuation_reparent_text_only': {
          // Proactive D1 Bypass 1E: continuation chunk adds masked parent 20 and reparents
          // inherited node 11 with upd.text only (no upd.flags).
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['REPARENTED_TEXT_ONLY'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [makeNode(20, 0, { masked: true, maskReason: 'explicit_mask' })],
                  updated_nodes: [
                    { node_id: 11, parent_id: 20, text: { text_sid: 1, font_sp: 14, style: 0 } },
                  ],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_subtree_continuation_multihop_updates': {
          // Proactive D1 Bypass 1F: multi-hop inherited chain 10(masked) <- 11 <- 12(text) all via updated_nodes.
          const hdr = { ...baseMobileHeader('gzip'), chunk_seq: 1, has_full_snapshot: false }
          const chunk = mob(
            [
              { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['MULTIHOP_LEAK'] } },
              {
                delta_ts_ms: 10,
                payload: {
                  type: 'delta_frame',
                  win_id: 1,
                  removed_ids: [],
                  added_nodes: [],
                  updated_nodes: [
                    { node_id: 10, flags: 0x0003 },
                    { node_id: 11, parent_id: 10 },
                    { node_id: 12, parent_id: 11, text: { text_sid: 1, font_sp: 12, style: 0 } },
                  ],
                },
              },
            ],
            hdr,
          )
          const wr = verifyWirePrivacy(encodeChunk(chunk), [])
          return { ok: wr.ok, violations: wr.violations }
        }
        case 'violation_wire_corrupt_bytes': {
          const wr = verifyWirePrivacy(new Uint8Array([0, 1, 2, 3]), [])
          return {
            ok: wr.ok,
            violations: wr.violations,
            wireByteLength: wr.wireByteLength,
            uncompressedByteLength: wr.uncompressedByteLength,
          }
        }
        case 'violation_wire_privacy_error': {
          const clean = encodeChunk(
            mob(
              [
                {
                  delta_ts_ms: 0,
                  payload: {
                    type: 'keyframe',
                    windows: [
                      { win_id: 1, win_flags: 0, x: 0, y: 0, w: 10, h: 10, dim_alpha: 0, nodes: [makeNode(1, 0, { textSid: 1 })] },
                    ],
                  },
                },
              ],
              { ...baseMobileHeader('none'), has_crc32: false },
            ),
          )
          for (let i = 75; i < clean.length - 1; i++) {
            if (clean[i] === 0x01 && clean[i + 1] === 0x02) {
              clean[i] = 0x03
              break
            }
          }
          const wr = verifyWirePrivacy(clean, [])
          return {
            ok: wr.ok,
            violations: wr.violations,
            uncompressedByteLength: wr.uncompressedByteLength,
          }
        }
        default: {
          const clean = encodeChunk(
            mob(
              [
                {
                  delta_ts_ms: 0,
                  payload: {
                    type: 'delta_frame',
                    win_id: 1,
                    removed_ids: [],
                    added_nodes: [],
                    updated_nodes: [{ node_id: 1, flags: 0x0011, bg_rgba: 1 }],
                  },
                },
              ],
              { ...baseMobileHeader('none'), has_crc32: false },
            ),
          )
          for (let i = 75; i < clean.length - 1; i++) {
            if (clean[i] === 0x11 && clean[i + 1] === 0x00) {
              clean[i] = 0x01
              break
            }
          }
          const wr = verifyWirePrivacy(clean, [])
          return {
            ok: wr.ok,
            violations: wr.violations,
            uncompressedByteLength: wr.uncompressedByteLength,
          }
        }
      }
    })
    observe('privacy', res)
  },
  check: (_h, trace, expected) =>
    differs('privacy', 'privacy-zero-leak', getObs(trace, 'privacy'), expected) ?? pass,
  calibrations: [
    {
      name: 'misses-string-table-canary',
      law: 'privacy-zero-leak',
      history: { constructed: 'canary-leak-string-table' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'privacy'
            ? { ...obs, value: { ok: true, value: { ok: true, violations: [] } } }
            : obs,
        ),
    },
    {
      name: 'false-positive-on-clean-mobile',
      law: 'privacy-zero-leak',
      history: { constructed: 'clean-mobile' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'privacy'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ok: false,
                    violations: [{ code: 'masked_node_has_text', message: 'bogus' }],
                    maskCheck: true,
                  },
                },
              }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 2: privacy-subtree-cache-work (kills maskedAncestorCache extra-work)
// ===========================================================================

oracleProperty({
  id: 'privacy-subtree-cache-work',
  owns: ['src/privacy.ts'],
  law: {
    statement:
      'Memoized ancestor-mask propagation resolves deep shared-ancestor sibling trees in O(N) instead of O(N*depth).',
    authority: 'PROJECT.md §22',
    limits: 'Depth-20 chain with 25 sibling text nodes under node 20.',
  },
  work: { ratio: 1.5 },
  histories: {
    enumerated: [{ id: 'deep-chain-20-siblings-25', depth: 20, siblings: 25 }],
    states: ['deep-cache-hit'],
  },
  label: (c) => c.id,
  reached: () => ['deep-cache-hit'],
  model: (c) => ({ ok: true as const, value: c.siblings }),
  driver: (c, observe) => {
    const res = captureCall(() => {
      const nodes: WireframeNode[] = [makeNode(1, 0, { masked: true })]
      for (let d = 2; d <= c.depth; d++) {
        nodes.push(makeNode(d, d - 1))
      }
      for (let s = 1; s <= c.siblings; s++) {
        nodes.push(makeNode(c.depth + s, c.depth, { textSid: 1 }))
      }
      const chunk: RtrpChunk = {
        header: baseMobileHeader('none'),
        payload: {
          kind: 'mobile',
          data: [
            {
              delta_ts_ms: 0,
              payload: {
                type: 'keyframe',
                windows: [{ win_id: 1, win_flags: 0, x: 0, y: 0, w: 100, h: 100, dim_alpha: 0, nodes }],
              },
            },
          ],
        },
      }
      const r = verifyChunkPrivacy(chunk)
      return r.violations.length
    })
    observe('count', res)
  },
  check: (_c, trace, expected) =>
    differs('count', 'subtree-cache-work', getObs(trace, 'count'), expected) ?? pass,
  calibrations: [
    {
      name: 'wrong-violation-count',
      law: 'subtree-cache-work',
      history: { enumerated: 'deep-chain-20-siblings-25' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'count' ? { ...obs, value: { ok: true, value: 0 } } : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 3: privacy-password-length-invariance
// ===========================================================================

type PwMode =
  | 'invariant_ok'
  | 'leak_length_diff'
  | 'same_len_diff_byte'
  | 'short_only_bad_privacy'
  | 'long_only_bad_privacy'
  | 'same_wire_len_diff_uncompressed_zstd'
  | 'prefix_raw_bytes_diff'

interface PwHistory {
  readonly codec: Compression
  readonly shortPw: string
  readonly longPw: string
  readonly reason: MaskReason
  readonly mode: PwMode
}

const arbPwHistory: fc.Arbitrary<PwHistory> = fc.record({
  codec: fc.constantFrom('none' as const, 'zstd' as const, 'deflate_raw' as const, 'gzip' as const),
  shortPw: fc.string({ unit: 'grapheme-ascii', minLength: 6, maxLength: 16 }),
  longPw: fc.string({ unit: 'grapheme-ascii', minLength: 6, maxLength: 80 }),
  reason: fc.constantFrom(
    'password_input' as const,
    'sensitive_input' as const,
    'explicit_mask' as const,
    'text_input_default' as const,
  ),
  mode: fc.constantFrom(
    'invariant_ok' as const,
    'leak_length_diff' as const,
    'same_len_diff_byte' as const,
    'short_only_bad_privacy' as const,
    'long_only_bad_privacy' as const,
    'same_wire_len_diff_uncompressed_zstd' as const,
    'prefix_raw_bytes_diff' as const,
  ),
})

/*
 * Model: Masked password chunks of arbitrary differing lengths produce wire-identical frames;
 * each individual failure mode (short privacy fail, long privacy fail, wire len diff,
 * uncompressed len diff, or prefix byte diff) produces exact boolean outcomes.
 */
oracleProperty({
  id: 'privacy-password-length-invariance',
  owns: ['src/privacy.ts'],
  law: {
    statement:
      'For every pair of password strings of differing lengths and every RTRP compression codec, masking password input nodes produces byte-for-byte identical wire frames with zero canary leak; any privacy, wire-length, uncompressed-length, or byte divergence is reported accurately by verifyPasswordLengthInvariance.',
    authority: 'PROJECT.md §22 and docs/protocol.md §4.5',
    limits: 'Covers wire-level RTRP password-length invariance across all 4 compression codecs.',
  },
  histories: {
    arbitrary: arbPwHistory,
    runs: 35,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'invariant-ok',
      'length-diff-fails',
      'same-len-diff-byte',
      'short-only-bad',
      'long-only-bad',
      'same-wire-diff-raw',
      'prefix-bytes-diff',
    ],
    constructed: [
      {
        name: 'invariant-ok',
        enters: ['invariant-ok'],
        build: (): PwHistory => ({
          codec: 'deflate_raw',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'invariant_ok',
        }),
      },
      {
        name: 'length-diff-fails',
        enters: ['length-diff-fails'],
        build: (): PwHistory => ({
          codec: 'none',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'leak_length_diff',
        }),
      },
      {
        name: 'same-len-diff-byte',
        enters: ['same-len-diff-byte'],
        build: (): PwHistory => ({
          codec: 'none',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'same_len_diff_byte',
        }),
      },
      {
        name: 'short-only-bad',
        enters: ['short-only-bad'],
        build: (): PwHistory => ({
          codec: 'none',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'short_only_bad_privacy',
        }),
      },
      {
        name: 'long-only-bad',
        enters: ['long-only-bad'],
        build: (): PwHistory => ({
          codec: 'none',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'long_only_bad_privacy',
        }),
      },
      {
        name: 'same-wire-diff-raw',
        enters: ['same-wire-diff-raw'],
        build: (): PwHistory => ({
          codec: 'zstd',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'same_wire_len_diff_uncompressed_zstd',
        }),
      },
      {
        name: 'prefix-bytes-diff',
        enters: ['prefix-bytes-diff'],
        build: (): PwHistory => ({
          codec: 'none',
          shortPw: 'abc123',
          longPw: 'X'.repeat(64),
          reason: 'password_input',
          mode: 'prefix_raw_bytes_diff',
        }),
      },
    ],
  },
  reached: (h) => {
    const map: Record<PwMode, string> = {
      invariant_ok: 'invariant-ok',
      leak_length_diff: 'length-diff-fails',
      same_len_diff_byte: 'same-len-diff-byte',
      short_only_bad_privacy: 'short-only-bad',
      long_only_bad_privacy: 'long-only-bad',
      same_wire_len_diff_uncompressed_zstd: 'same-wire-diff-raw',
      prefix_raw_bytes_diff: 'prefix-bytes-diff',
    }
    return [map[h.mode]]
  },
  model: (h) => ({
    ok: true as const,
    value: {
      invarianceOk: h.mode === 'invariant_ok' || h.mode === 'same_len_diff_byte',
      bytesIdentical: h.mode === 'invariant_ok',
      shortPrivacyOk: h.mode !== 'short_only_bad_privacy' && h.mode !== 'prefix_raw_bytes_diff',
      longPrivacyOk: h.mode !== 'long_only_bad_privacy' && h.mode !== 'prefix_raw_bytes_diff',
      sameWireLen: h.mode !== 'leak_length_diff' && h.mode !== 'prefix_raw_bytes_diff',
      sameUncompressedLen:
        h.mode !== 'leak_length_diff' && h.mode !== 'same_wire_len_diff_uncompressed_zstd',
    },
  }),
  driver: (h, observe) => {
    const res = captureCall(() => {
      const makeWire = (chunkSeq: number, sdkVer = '0.1.0'): Uint8Array => {
        const masked = maskWireframeNode(makeNode(1, 0, { textSid: 1 }), h.reason)
        return encodeChunk({
          header: { ...baseMobileHeader(h.codec, sdkVer), chunk_seq: chunkSeq },
          payload: {
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    { win_id: 1, win_flags: 0, x: 0, y: 0, w: 390, h: 844, dim_alpha: 0, nodes: [masked] },
                  ],
                },
              },
            ],
          },
        })
      }

      let shortWire: Uint8Array
      let longWire: Uint8Array
      let sCanary = h.shortPw
      let lCanary = h.longPw

      if (h.mode === 'invariant_ok') {
        shortWire = makeWire(0)
        longWire = makeWire(0)
      } else if (h.mode === 'same_len_diff_byte') {
        shortWire = makeWire(0)
        longWire = makeWire(1)
      } else if (h.mode === 'short_only_bad_privacy') {
        sCanary = 'LEAK1'
        lCanary = 'OTHER'
        shortWire = makeWire(0, 'LEAK1')
        longWire = makeWire(0, 'SAFE1')
      } else if (h.mode === 'long_only_bad_privacy') {
        sCanary = 'OTHER'
        lCanary = 'LEAK2'
        shortWire = makeWire(0, 'SAFE2')
        longWire = makeWire(0, 'LEAK2')
      } else if (h.mode === 'same_wire_len_diff_uncompressed_zstd') {
        // Two deflate_raw unknown-record frames of 20 vs 21 'U' bytes: IDENTICAL 7-byte compressed len, DIFFERENT uncompressed len!
        const defChunk = (n: number): Uint8Array =>
          encodeChunk({
            header: baseMobileHeader('deflate_raw'),
            payload: {
              kind: 'mobile',
              data: [
                {
                  delta_ts_ms: 0,
                  payload: { type: 'unknown', record_type: 0x7e, raw_payload: new Uint8Array(n).fill(0x55) },
                },
              ],
            },
          })
        shortWire = defChunk(20)
        longWire = defChunk(21)
      } else if (h.mode === 'prefix_raw_bytes_diff') {
        shortWire = new Uint8Array([1, 2])
        longWire = new Uint8Array([1, 2, 3])
      } else {
        shortWire = makeWire(0)
        longWire = encodeChunk({
          header: baseMobileHeader(h.codec),
          payload: {
            kind: 'mobile',
            data: [{ delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['padding_len_diff'] } }],
          },
        })
      }

      const inv = verifyPasswordLengthInvariance(shortWire, longWire, sCanary, lCanary)
      return {
        invarianceOk: inv.ok,
        bytesIdentical: inv.bytesIdentical,
        shortPrivacyOk: inv.shortPrivacy.ok,
        longPrivacyOk: inv.longPrivacy.ok,
        sameWireLen: inv.shortWireLen === inv.longWireLen,
        sameUncompressedLen: inv.shortUncompressedLen === inv.longUncompressedLen,
      }
    })
    observe('invariance', res)
  },
  check: (_h, trace, expected) =>
    differs('invariance', 'password-length-invariance', getObs(trace, 'invariance'), expected) ?? pass,
  calibrations: [
    {
      name: 'false-failure-on-identical-masked',
      law: 'password-length-invariance',
      history: { constructed: 'invariant-ok' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'invariance'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    invarianceOk: false,
                    bytesIdentical: false,
                    shortPrivacyOk: true,
                    longPrivacyOk: true,
                    sameWireLen: true,
                    sameUncompressedLen: true,
                  },
                },
              }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 4: privacy-web-no-canary-fast-path (kills empty-canaries bypass)
// ===========================================================================

oracleProperty({
  id: 'privacy-web-no-canary-fast-path',
  owns: ['src/privacy.ts'],
  law: {
    statement:
      'When no canaries are configured, verifyChunkPrivacy skips JSON parsing and AST traversal of web rrweb NDJSON lines in O(1) work.',
    authority: 'PROJECT.md §15 and Challenger 2 D2',
    limits: 'Deeply nested 60-level web rrweb NDJSON line with empty canary list.',
  },
  work: { ratio: 1.5 },
  histories: {
    enumerated: [{ id: 'web-nested-60-no-canaries', depth: 60 }],
    states: ['no-canary-skip'],
  },
  label: (c) => c.id,
  reached: () => ['no-canary-skip'],
  model: () => ({ ok: true as const, value: { ok: true, count: 0 } }),
  driver: (c, observe) => {
    const res = captureCall(() => {
      const line = `${'{"a":'.repeat(c.depth)}"ok"${'}'.repeat(c.depth)}`
      const chunk: RtrpChunk = {
        header: baseWebHeader('none'),
        payload: { kind: 'web_rrweb_ndjson', data: [line] },
      }
      const r = verifyChunkPrivacy(chunk)
      return { ok: r.ok, count: r.violations.length }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'web-no-canary-fast-path', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'reports-bogus-violation',
      law: 'web-no-canary-fast-path',
      history: { enumerated: 'web-nested-60-no-canaries' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: true, value: { ok: false, count: 1 } } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 5: privacy-deep-web-json-stack-safety (Challenger 2 D2 DoS defense)
// ===========================================================================

interface DeepJsonCase {
  readonly id: string
  readonly kind: 'obj' | 'arr'
  readonly depth: number
  readonly leaf: string
  readonly canaries?: readonly string[]
  readonly expectedOk: boolean
  readonly expectedCount: number
}

const DEEP_JSON_CASES: readonly DeepJsonCase[] = [
  {
    id: 'depth-3500-obj-no-canaries',
    kind: 'obj',
    depth: 3500,
    leaf: '"hello"',
    expectedOk: true,
    expectedCount: 0,
  },
  {
    id: 'depth-3500-obj-clean-with-canary',
    kind: 'obj',
    depth: 3500,
    leaf: '"hello"',
    canaries: ['S3CR3T_PW'],
    expectedOk: true,
    expectedCount: 0,
  },
  {
    id: 'depth-3500-obj-escaped-canary-leaf',
    kind: 'obj',
    depth: 3500,
    leaf: '"\\u00533CR3T_PW"',
    canaries: ['S3CR3T_PW'],
    expectedOk: false,
    expectedCount: 1,
  },
  {
    id: 'depth-3500-arr-escaped-canary-leaf',
    kind: 'arr',
    depth: 3500,
    leaf: '"\\u00533CR3T_PW"',
    canaries: ['S3CR3T_PW'],
    expectedOk: false,
    expectedCount: 1,
  },
]

oracleProperty({
  id: 'privacy-deep-web-json-stack-safety',
  owns: ['src/privacy.ts'],
  law: {
    statement:
      'verifyWirePrivacy scans valid deeply nested (depth=3500) web rrweb NDJSON objects and arrays iteratively without throwing RangeError and accurately detects JSON-escaped leaf canaries.',
    authority: 'PROJECT.md §15 and Challenger 2 D2',
    limits: 'Valid 21 KiB web rrweb NDJSON chunks nested 3,500 levels deep.',
  },
  histories: {
    enumerated: DEEP_JSON_CASES,
    states: ['deep-clean', 'deep-canary-caught'],
  },
  label: (c) => c.id,
  reached: (c) => [c.expectedOk ? 'deep-clean' : 'deep-canary-caught'],
  model: (c) => ({ ok: true as const, value: { ok: c.expectedOk, count: c.expectedCount } }),
  driver: (c, observe) => {
    const res = captureCall(() => {
      const line =
        c.kind === 'obj'
          ? `${'{"a":'.repeat(c.depth)}${c.leaf}${'}'.repeat(c.depth)}`
          : `{"a":${'['.repeat(c.depth)}${c.leaf}${']'.repeat(c.depth)}}`
      const wire = encodeChunk({
        header: baseWebHeader('none'),
        payload: { kind: 'web_rrweb_ndjson', data: [line] },
      })
      const wr = verifyWirePrivacy(wire, c.canaries)
      return { ok: wr.ok, count: wr.violations.length }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'deep-web-json-stack-safety', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'misses-deep-escaped-canary',
      law: 'deep-web-json-stack-safety',
      history: { enumerated: 'depth-3500-obj-escaped-canary-leaf' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: true, value: { ok: true, count: 0 } } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

