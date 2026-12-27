import { decodeChunkDetailed } from './codec.js'
import { RtrpError } from './errors.js'
import { resolveSid } from './reconstructor.js'
import {
  NODE_FLAG_HAS_BG,
  NODE_FLAG_HAS_BORDER,
  NODE_FLAG_HAS_FG,
  NODE_FLAG_HAS_MASK_REASON,
  NODE_FLAG_HAS_RADIUS,
  NODE_FLAG_HAS_SCROLL,
  NODE_FLAG_HAS_TEST_ID,
  NODE_FLAG_HAS_TEXT,
  NODE_FLAG_MASKED,
  NODE_FLAG_OPACITY_LT_1,
  WIN_FLAG_SECURE,
} from './types.js'
import type { MaskReason, NodeUpdate, RtrpChunk, WireframeNode } from './types.js'

const UTF8_ENCODER = new TextEncoder()

export type PrivacyViolationCode =
  | 'masked_node_has_text'
  | 'secure_window_has_nodes'
  | 'masked_delta_has_text'
  | 'inconsistent_delta_flags'
  | 'unmasked_text_in_masked_subtree'
  | 'delta_text_on_masked_node'
  | 'delta_nodes_in_secure_window'
  | 'canary_in_string_table'
  | 'canary_in_decoded_record'
  | 'canary_in_uncompressed_payload'
  | 'canary_in_wire_bytes'
  | 'canary_in_web_ndjson'
  | 'wire_decode_error'

export interface PrivacyViolationDetail {
  readonly code: PrivacyViolationCode
  readonly message: string
  readonly recordIndex?: number
  readonly winId?: number
  readonly nodeId?: number
  readonly ancestorNodeId?: number
  readonly canary?: string
}

export interface PrivacyVerificationResult {
  readonly ok: boolean
  readonly violations: readonly PrivacyViolationDetail[]
}

export interface VerifyChunkPrivacyOptions {
  readonly canaries?: readonly string[]
}

export interface WirePrivacyVerificationResult extends PrivacyVerificationResult {
  readonly wireByteLength: number
  readonly uncompressedByteLength: number | null
}

export interface PasswordLengthInvarianceResult {
  readonly ok: boolean
  readonly shortWireLen: number
  readonly longWireLen: number
  readonly shortUncompressedLen: number | null
  readonly longUncompressedLen: number | null
  readonly bytesIdentical: boolean
  readonly shortPrivacy: WirePrivacyVerificationResult
  readonly longPrivacy: WirePrivacyVerificationResult
}

interface NormalizedCanary {
  readonly text: string
  readonly bytes: Uint8Array
}

interface TrackedNode {
  readonly nodeId: number
  parentId: number
  masked: boolean
  hasText: boolean
}

function normalizeCanaries(canaries?: readonly string[]): NormalizedCanary[] {
  if (canaries === undefined) {
    return []
  }
  const seen = new Set<string>()
  const out: NormalizedCanary[] = []
  for (const text of canaries) {
    if (text.length === 0 || seen.has(text)) {
      continue
    }
    seen.add(text)
    out.push({ text, bytes: UTF8_ENCODER.encode(text) })
  }
  return out
}

function scanStringForCanaries(
  value: string,
  canaries: readonly NormalizedCanary[],
  code: PrivacyViolationCode,
  violations: PrivacyViolationDetail[],
  extra?: { readonly recordIndex?: number; readonly winId?: number; readonly nodeId?: number },
): void {
  for (const canary of canaries) {
    if (value.includes(canary.text)) {
      violations.push({
        code,
        message: `canary leaked in ${code}`,
        canary: canary.text,
        ...extra,
      })
    }
  }
}

function scanOptionalSid(
  table: readonly string[],
  sid: number | undefined,
  canaries: readonly NormalizedCanary[],
  violations: PrivacyViolationDetail[],
  extra: { readonly recordIndex: number; readonly winId?: number; readonly nodeId?: number },
): void {
  scanStringForCanaries(
    resolveSid(table, sid),
    canaries,
    'canary_in_decoded_record',
    violations,
    extra,
  )
}

function scanBytesForCanaries(
  bytes: Uint8Array,
  canaries: readonly NormalizedCanary[],
  code: PrivacyViolationCode,
  violations: PrivacyViolationDetail[],
  extra?: { readonly recordIndex?: number; readonly winId?: number },
): void {
  for (const canary of canaries) {
    const needle = canary.bytes
    const limit = bytes.length - needle.length
    for (let i = 0; i <= limit; i++) {
      let matched = true
      for (let j = 0; j < needle.length; j++) {
        if (bytes[i + j]! !== needle[j]!) {
          matched = false
          break
        }
      }
      if (matched) {
        violations.push({
          code,
          message: `canary bytes leaked in ${code}`,
          canary: canary.text,
          ...extra,
        })
        break
      }
    }
  }
}

function scanJsonValueForCanaries(
  root: unknown,
  canaries: readonly NormalizedCanary[],
  lineIndex: number,
  seenCanaries: Set<string>,
  violations: PrivacyViolationDetail[],
): void {
  const queue: unknown[] = [root]
  for (let i = 0; i !== queue.length; i++) {
    const curr = queue[i]
    if (typeof curr === 'string') {
      for (const canary of canaries) {
        if (!seenCanaries.has(canary.text) && curr.includes(canary.text)) {
          seenCanaries.add(canary.text)
          violations.push({
            code: 'canary_in_web_ndjson',
            message: 'canary leaked in web rrweb NDJSON string value',
            recordIndex: lineIndex,
            canary: canary.text,
          })
        }
      }
    } else if (Array.isArray(curr)) {
      for (const item of curr) {
        queue.push(item)
      }
    } else if (typeof curr === 'object' && curr !== null) {
      for (const [key, nested] of Object.entries(curr)) {
        queue.push(key, nested)
      }
    }
  }
}

function hasInconsistentDeltaFlags(upd: NodeUpdate): boolean {
  const f = upd.flags!
  return (
    ((f & NODE_FLAG_HAS_BG) === 0 && upd.bg_rgba !== undefined) ||
    ((f & NODE_FLAG_HAS_FG) === 0 && upd.fg_rgba !== undefined) ||
    ((f & NODE_FLAG_HAS_BORDER) === 0 && upd.border !== undefined) ||
    ((f & NODE_FLAG_HAS_RADIUS) === 0 && upd.radius_dp !== undefined) ||
    ((f & NODE_FLAG_OPACITY_LT_1) === 0 && upd.opacity !== undefined) ||
    ((f & NODE_FLAG_HAS_TEXT) === 0 && upd.text !== undefined) ||
    ((f & NODE_FLAG_HAS_SCROLL) === 0 && upd.scroll !== undefined) ||
    ((f & NODE_FLAG_HAS_TEST_ID) === 0 && upd.test_id_sid !== undefined) ||
    ((f & NODE_FLAG_HAS_MASK_REASON) === 0 && upd.mask_reason !== undefined)
  )
}

function checkMaskedSubtreePropagation(
  winId: number,
  nodes: ReadonlyMap<number, TrackedNode>,
  recordIndex: number,
  violations: PrivacyViolationDetail[],
): void {
  const maskedAncestorCache = new Map<number, number | null>()

  const findMaskedAncestor = (startNodeId: number): number | null => {
    const visited = new Set<number>()
    const trail: number[] = []
    let currId = startNodeId
    let found: number | null = null

    while (currId !== 0) {
      const cached = maskedAncestorCache.get(currId)
      if (cached !== undefined) {
        found = cached
        break
      }
      if (visited.has(currId)) {
        found = null
        break
      }
      const node = nodes.get(currId)
      if (node === undefined) {
        found = null
        break
      }
      visited.add(currId)
      trail.push(currId)
      if (node.masked) {
        found = node.nodeId
        break
      }
      currId = node.parentId
    }

    for (const id of trail) {
      maskedAncestorCache.set(id, found)
    }
    return found
  }

  for (const node of nodes.values()) {
    if (!node.hasText || node.masked) {
      continue
    }
    const ancestorNodeId = findMaskedAncestor(node.parentId)
    if (ancestorNodeId !== null) {
      violations.push({
        code: 'unmasked_text_in_masked_subtree',
        message: 'unmasked node with text inside masked ancestor subtree',
        recordIndex,
        winId,
        nodeId: node.nodeId,
        ancestorNodeId,
      })
    }
  }
}

/**
 * Strips text from a `WireframeNode` and marks it masked with zero password-length side-channel.
 */
export function maskWireframeNode(node: WireframeNode, reason?: MaskReason): WireframeNode {
  const { text: _droppedText, ...rest } = node
  return {
    ...rest,
    masked: true,
    mask_reason: reason ?? node.mask_reason ?? 'explicit_mask',
  }
}

/**
 * Verifies all structural RTRP privacy invariants (including cycle-safe masked-ancestor subtree
 * propagation across Keyframes and DeltaFrames) plus literal UTF-8 secret canary zero-leak.
 */
export function verifyChunkPrivacy(
  chunk: RtrpChunk,
  options?: VerifyChunkPrivacyOptions,
): PrivacyVerificationResult {
  const canaries = normalizeCanaries(options?.canaries)
  const violations: PrivacyViolationDetail[] = []

  scanStringForCanaries(chunk.header.sdk_ver, canaries, 'canary_in_decoded_record', violations)
  scanBytesForCanaries(chunk.header.extensions, canaries, 'canary_in_decoded_record', violations)

  if (chunk.payload.kind === 'web_rrweb_ndjson') {
    if (canaries.length !== 0) {
      for (let i = 0; i < chunk.payload.data.length; i++) {
        const line = chunk.payload.data[i]!
        const seenLineCanaries = new Set<string>()
        for (const canary of canaries) {
          if (line.includes(canary.text)) {
            seenLineCanaries.add(canary.text)
            violations.push({
              code: 'canary_in_web_ndjson',
              message: 'canary leaked in web rrweb NDJSON line',
              recordIndex: i,
              canary: canary.text,
            })
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        scanJsonValueForCanaries(parsed, canaries, i, seenLineCanaries, violations)
      }
    }
    return { ok: violations.length === 0, violations }
  }

  const stringTable: string[] = ['']
  const secureWindows = new Set<number>()
  const trackedWindows = new Map<number, Map<number, TrackedNode>>()

  for (let recordIndex = 0; recordIndex < chunk.payload.data.length; recordIndex++) {
    const p = chunk.payload.data[recordIndex]!.payload

    switch (p.type) {
      case 'string_table_append':
        for (const str of p.strings) {
          stringTable.push(str)
          scanStringForCanaries(str, canaries, 'canary_in_string_table', violations, {
            recordIndex,
          })
        }
        break
      case 'session_meta':
        scanStringForCanaries(
          resolveSid(stringTable, p.os_ver_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        scanStringForCanaries(
          resolveSid(stringTable, p.device_model_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        scanStringForCanaries(
          resolveSid(stringTable, p.app_ver_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        break
      case 'keyframe':
        secureWindows.clear()
        trackedWindows.clear()
        for (const win of p.windows) {
          const isSecure = (win.win_flags & WIN_FLAG_SECURE) !== 0
          if (isSecure) {
            secureWindows.add(win.win_id)
            if (win.nodes.length > 0) {
              violations.push({
                code: 'secure_window_has_nodes',
                message: 'FLAG_SECURE window must have zero nodes',
                recordIndex,
                winId: win.win_id,
              })
            }
          }
          const nodes = new Map<number, TrackedNode>()
          for (const node of win.nodes) {
            if (node.masked && node.text !== undefined) {
              violations.push({
                code: 'masked_node_has_text',
                message: 'masked WireframeNode must not carry text',
                recordIndex,
                winId: win.win_id,
                nodeId: node.node_id,
              })
            }
            if (node.text !== undefined) {
              scanStringForCanaries(
                resolveSid(stringTable, node.text.text_sid),
                canaries,
                'canary_in_decoded_record',
                violations,
                { recordIndex, winId: win.win_id, nodeId: node.node_id },
              )
            }
            scanOptionalSid(stringTable, node.test_id_sid, canaries, violations, {
              recordIndex,
              winId: win.win_id,
              nodeId: node.node_id,
            })
            nodes.set(node.node_id, {
              nodeId: node.node_id,
              parentId: node.parent_id,
              masked: node.masked,
              hasText: node.text !== undefined,
            })
          }
          trackedWindows.set(win.win_id, nodes)
          checkMaskedSubtreePropagation(win.win_id, nodes, recordIndex, violations)
        }
        break
      case 'delta_frame': {
        if (
          secureWindows.has(p.win_id) &&
          (p.added_nodes.length > 0 || p.updated_nodes.length > 0)
        ) {
          violations.push({
            code: 'delta_nodes_in_secure_window',
            message: 'DeltaFrame attempted to add or update nodes in FLAG_SECURE window',
            recordIndex,
            winId: p.win_id,
          })
        }

        let nodes = trackedWindows.get(p.win_id)
        if (nodes === undefined) {
          nodes = new Map()
          trackedWindows.set(p.win_id, nodes)
        }

        for (const id of p.removed_ids) {
          nodes.delete(id)
        }

        for (const node of p.added_nodes) {
          if (node.masked && node.text !== undefined) {
            violations.push({
              code: 'masked_node_has_text',
              message: 'masked added WireframeNode must not carry text',
              recordIndex,
              winId: p.win_id,
              nodeId: node.node_id,
            })
          }
          if (node.text !== undefined) {
            scanStringForCanaries(
              resolveSid(stringTable, node.text.text_sid),
              canaries,
              'canary_in_decoded_record',
              violations,
              { recordIndex, winId: p.win_id, nodeId: node.node_id },
            )
          }
          scanOptionalSid(stringTable, node.test_id_sid, canaries, violations, {
            recordIndex,
            winId: p.win_id,
            nodeId: node.node_id,
          })
          nodes.set(node.node_id, {
            nodeId: node.node_id,
            parentId: node.parent_id,
            masked: node.masked,
            hasText: node.text !== undefined,
          })
        }

        for (const upd of p.updated_nodes) {
          if (upd.flags !== undefined) {
            if (
              (upd.flags & NODE_FLAG_MASKED) !== 0 &&
              ((upd.flags & NODE_FLAG_HAS_TEXT) !== 0 || upd.text !== undefined)
            ) {
              violations.push({
                code: 'masked_delta_has_text',
                message: 'DeltaFrame NodeUpdate sets masked with text',
                recordIndex,
                winId: p.win_id,
                nodeId: upd.node_id,
              })
            } else if (hasInconsistentDeltaFlags(upd)) {
              violations.push({
                code: 'inconsistent_delta_flags',
                message: 'DeltaFrame NodeUpdate has inconsistent attribute flags',
                recordIndex,
                winId: p.win_id,
                nodeId: upd.node_id,
              })
            }
          }

          if (upd.text !== undefined) {
            scanStringForCanaries(
              resolveSid(stringTable, upd.text.text_sid),
              canaries,
              'canary_in_decoded_record',
              violations,
              { recordIndex, winId: p.win_id, nodeId: upd.node_id },
            )
          }
          scanOptionalSid(stringTable, upd.test_id_sid, canaries, violations, {
            recordIndex,
            winId: p.win_id,
            nodeId: upd.node_id,
          })

          const tracked = nodes.get(upd.node_id)
          if (tracked !== undefined) {
            if (upd.parent_id !== undefined) tracked.parentId = upd.parent_id
            if (upd.flags !== undefined) {
              tracked.masked = (upd.flags & NODE_FLAG_MASKED) !== 0
              tracked.hasText = (upd.flags & NODE_FLAG_HAS_TEXT) !== 0
            } else if (tracked.masked && upd.text !== undefined) {
              violations.push({
                code: 'delta_text_on_masked_node',
                message: 'DeltaFrame attached text to already-masked node',
                recordIndex,
                winId: p.win_id,
                nodeId: upd.node_id,
              })
            }
            if (upd.text !== undefined) {
              tracked.hasText = true
            }
          } else {
            nodes.set(upd.node_id, {
              nodeId: upd.node_id,
              parentId: upd.parent_id ?? 0,
              masked: upd.flags !== undefined && (upd.flags & NODE_FLAG_MASKED) !== 0,
              hasText:
                upd.text !== undefined ||
                (upd.flags !== undefined && (upd.flags & NODE_FLAG_HAS_TEXT) !== 0),
            })
          }
        }

        checkMaskedSubtreePropagation(p.win_id, nodes, recordIndex, violations)
        break
      }
      case 'navigation_event':
        scanStringForCanaries(
          resolveSid(stringTable, p.route_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        scanStringForCanaries(
          resolveSid(stringTable, p.prev_route_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        break
      case 'custom_marker':
        scanStringForCanaries(
          resolveSid(stringTable, p.event_name_sid),
          canaries,
          'canary_in_decoded_record',
          violations,
          { recordIndex },
        )
        break
      case 'dirty_tile_frame':
        for (const tile of p.tiles) {
          scanBytesForCanaries(tile.data, canaries, 'canary_in_decoded_record', violations, {
            recordIndex,
            winId: p.win_id,
          })
        }
        break
      case 'unknown':
        scanBytesForCanaries(p.raw_payload, canaries, 'canary_in_decoded_record', violations, {
          recordIndex,
        })
        break
      default:
        break
    }
  }

  return { ok: violations.length === 0, violations }
}

/**
 * Verifies raw RTRP wire bytes, decompressed payload bytes, and decoded records for
 * zero secret canary leaks and zero structural privacy violations.
 */
export function verifyWirePrivacy(
  rawBytes: Uint8Array,
  canaries?: readonly string[],
): WirePrivacyVerificationResult {
  const normalized = normalizeCanaries(canaries)
  const violations: PrivacyViolationDetail[] = []

  scanBytesForCanaries(rawBytes, normalized, 'canary_in_wire_bytes', violations)

  let decoded: ReturnType<typeof decodeChunkDetailed>
  try {
    decoded = decodeChunkDetailed(rawBytes)
  } catch (err) {
    const rtrpCode = err instanceof RtrpError ? err.code : 'unknown'
    const code: PrivacyViolationCode =
      rtrpCode === 'privacy_violation'
        ? 'masked_node_has_text'
        : rtrpCode === 'inconsistent_delta_flags'
          ? 'inconsistent_delta_flags'
          : 'wire_decode_error'
    violations.push({
      code,
      message: `wire decode failed: ${rtrpCode}`,
    })
    return {
      ok: false,
      violations,
      wireByteLength: rawBytes.byteLength,
      uncompressedByteLength: null,
    }
  }

  scanBytesForCanaries(decoded.rawPayload, normalized, 'canary_in_uncompressed_payload', violations)

  const chunkResult = verifyChunkPrivacy(decoded.chunk, { canaries })
  for (const v of chunkResult.violations) {
    violations.push(v)
  }

  return {
    ok: violations.length === 0,
    violations,
    wireByteLength: rawBytes.byteLength,
    uncompressedByteLength: decoded.rawPayload.byteLength,
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false
  }
  for (let i = 0; i !== a.byteLength; i++) {
    if (a[i]! !== b[i]!) {
      return false
    }
  }
  return true
}

/**
 * Verifies zero password-length side-channel and zero canary leaks between two RTRP wire
 * chunks captured with passwords of different lengths.
 */
export function verifyPasswordLengthInvariance(
  shortPasswordWireBytes: Uint8Array,
  longPasswordWireBytes: Uint8Array,
  shortCanary: string,
  longCanary: string,
): PasswordLengthInvarianceResult {
  const canaries = [shortCanary, longCanary]
  const shortPrivacy = verifyWirePrivacy(shortPasswordWireBytes, canaries)
  const longPrivacy = verifyWirePrivacy(longPasswordWireBytes, canaries)
  const shortWireLen = shortPasswordWireBytes.byteLength
  const longWireLen = longPasswordWireBytes.byteLength
  const shortUncompressedLen = shortPrivacy.uncompressedByteLength
  const longUncompressedLen = longPrivacy.uncompressedByteLength
  const identical = bytesEqual(shortPasswordWireBytes, longPasswordWireBytes)

  return {
    ok:
      shortPrivacy.ok &&
      longPrivacy.ok &&
      shortWireLen === longWireLen &&
      shortUncompressedLen === longUncompressedLen,
    shortWireLen,
    longWireLen,
    shortUncompressedLen,
    longUncompressedLen,
    bytesIdentical: identical,
    shortPrivacy,
    longPrivacy,
  }
}
