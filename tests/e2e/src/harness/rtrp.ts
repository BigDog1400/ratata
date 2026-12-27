import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
import * as fzstd from 'fzstd';

export const RTRP_MAGIC_BYTES = new Uint8Array([0x52, 0x54, 0x52, 0x50]); // "RTRP"
export const RTRP_VERSION_1 = 1;
export const RTRP_MIN_HEADER_BODY_LEN = 69; // 16+16+4+8+8+1+2+2+2+1+1+0+4+4
export const RTRP_PREFIX_AND_LEN_BYTES = 8; // 4 magic + 1 ver + 1 flags + 2 header_len
export const RTRP_MAX_SDK_VER_LEN = 32;
export const RTRP_MAX_UNCOMPRESSED_LEN = 2_097_152; // 2 MiB hard cap
export const RTRP_MAX_COMPRESSED_LEN = 524_288; // 512 KiB hard cap
export const RTRP_MAX_RECORDS_PER_CHUNK = 65_536;
export const RTRP_MAX_WINDOWS_PER_KEYFRAME = 64;
export const RTRP_MAX_NODES_PER_WINDOW = 4_096;
export const RTRP_MAX_MASK_REGIONS_PER_RECORD = 1_024;
export const RTRP_MAX_TILES_PER_FRAME = 256;
export const RTRP_MAX_STRINGS_PER_APPEND = 4_096;
export const RTRP_MAX_STRING_BYTE_LEN = 4_096;

export const RPACK_MAGIC_BYTES = new Uint8Array([0x52, 0x50, 0x41, 0x4b]); // "RPAK"
export const RPACK_TAIL_MAGIC_BYTES = new Uint8Array([0x4b, 0x41, 0x50, 0x52]); // "KAPR"
export const RPACK_VERSION_1 = 1;
export const RPACK_HEADER_LEN = 16;
export const RPACK_TAIL_LEN = 24;
export const RPACK_INDEX_ENTRY_LEN = 72;
export const RPACK_MIN_LEN = 44; // 16 header + 4 entry_count + 24 tail
export const RPACK_MAX_ENTRIES = 1_048_576;

export const ZSTD_MAGIC_BYTES = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]);
export const GZIP_MAGIC_BYTES = new Uint8Array([0x1f, 0x8b]);
export const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

export const RtrpCompression = {
  None: 0,
  Zstd: 1,
  DeflateRaw: 2,
  Gzip: 3,
} as const;
export type RtrpCompressionCode = (typeof RtrpCompression)[keyof typeof RtrpCompression];

export const RtrpCaptureMode = {
  MobileWireframe: 0,
  MobileWireframeTiles: 1,
  WebRrwebNdjson: 2,
} as const;
export type RtrpCaptureModeCode = (typeof RtrpCaptureMode)[keyof typeof RtrpCaptureMode];

export const RtrpPlatform = {
  Android: 1,
  Ios: 2,
  Web: 3,
  RnAndroid: 4,
  RnIos: 5,
} as const;
export type RtrpPlatformCode = (typeof RtrpPlatform)[keyof typeof RtrpPlatform];

export const RtrpOrientation = {
  Portrait: 0,
  LandscapeLeft: 1,
  Portrait180: 2,
  LandscapeRight: 3,
} as const;
export type RtrpOrientationCode = (typeof RtrpOrientation)[keyof typeof RtrpOrientation];

export const RtrpRecordType = {
  SessionMeta: 0x00,
  Keyframe: 0x01,
  DeltaFrame: 0x02,
  TouchEvent: 0x03,
  ScrollEvent: 0x04,
  NavigationEvent: 0x05,
  ViewportEvent: 0x06,
  MaskRegion: 0x07,
  DirtyTileFrame: 0x08,
  LifecycleEvent: 0x09,
  CustomMarker: 0x0a,
  StringTableAppend: 0x0f,
} as const;
export type RtrpRecordTypeCode = (typeof RtrpRecordType)[keyof typeof RtrpRecordType];

export const WireframeNodeFlag = {
  Visible: 1 << 0,
  Masked: 1 << 1,
  Clipped: 1 << 2,
  Clickable: 1 << 3,
  HasBg: 1 << 4,
  HasFg: 1 << 5,
  HasBorder: 1 << 6,
  HasRadius: 1 << 7,
  OpacityLt1: 1 << 8,
  HasText: 1 << 9,
  HasScroll: 1 << 10,
  HasTestId: 1 << 11,
  HasMaskReason: 1 << 12,
  Focused: 1 << 13,
  Checked: 1 << 14,
  Disabled: 1 << 15,
} as const;

export const WireframeNodeKind = {
  Container: 0,
  Text: 1,
  Input: 2,
  Button: 3,
  Image: 4,
  Scroll: 5,
  Switch: 6,
  CheckRadio: 7,
  Slider: 8,
  WebView: 9,
  Modal: 10,
  NavBar: 11,
  Icon: 12,
  Masked: 13,
  MediaSurface: 14,
  ListItem: 15,
} as const;
export type WireframeNodeKindCode = (typeof WireframeNodeKind)[keyof typeof WireframeNodeKind];

export const WindowFlag = {
  IsDialog: 0x01,
  IsSecure: 0x02,
  HasDimBackdrop: 0x04,
  IsFocused: 0x08,
} as const;

export const DeltaChangeMask = {
  Parent: 0x0001,
  Kind: 0x0002,
  Flags: 0x0004,
  Pos: 0x0008,
  Size: 0x0010,
  Bg: 0x0020,
  Fg: 0x0040,
  Border: 0x0080,
  Radius: 0x0100,
  Opacity: 0x0200,
  Text: 0x0400,
  Scroll: 0x0800,
  TestId: 0x1000,
  MaskReason: 0x2000,
  ReservedMask: 0xc000,
} as const;

export const TouchPhase = {
  Down: 0,
  Move: 1,
  Up: 2,
  Cancel: 3,
  Tap: 4,
  LongPress: 5,
  Swipe: 6,
} as const;
export type TouchPhaseCode = (typeof TouchPhase)[keyof typeof TouchPhase];

export const SwipeDirection = {
  Up: 0,
  Down: 1,
  Left: 2,
  Right: 3,
} as const;
export type SwipeDirectionCode = (typeof SwipeDirection)[keyof typeof SwipeDirection];

export const NavigationType = {
  Push: 0,
  Pop: 1,
  Replace: 2,
  Tab: 3,
  Modal: 4,
  DeepLink: 5,
} as const;
export type NavigationTypeCode = (typeof NavigationType)[keyof typeof NavigationType];

export const MaskReason = {
  Unspecified: 0,
  PasswordInput: 1,
  SensitiveInput: 2,
  TextInputDefault: 3,
  ExplicitMask: 4,
  FlagSecure: 5,
  WebViewOrMedia: 6,
  AllTextPolicy: 7,
  AllImagesPolicy: 8,
  PiiScrubber: 9,
  FailClosedError: 10,
} as const;
export type MaskReasonCode = (typeof MaskReason)[keyof typeof MaskReason];

export const DirtyTileFormat = {
  Webp: 1,
  Png: 2,
} as const;
export type DirtyTileFormatCode = (typeof DirtyTileFormat)[keyof typeof DirtyTileFormat];

export const LifecycleState = {
  Foreground: 0,
  Background: 1,
  Inactive: 2,
  LowMemoryThrottle: 3,
  LowBatteryThrottle: 4,
  Paused: 5,
  Resumed: 6,
  FramesDropped: 7,
} as const;
export type LifecycleStateCode = (typeof LifecycleState)[keyof typeof LifecycleState];

export type RtrpErrorCode =
  | 'TRUNCATED_PREFIX'
  | 'INVALID_MAGIC'
  | 'UNSUPPORTED_VERSION'
  | 'RESERVED_FLAG_SET'
  | 'INVALID_CAPTURE_MODE'
  | 'HEADER_TOO_SHORT'
  | 'HEADER_TOO_LARGE'
  | 'TRUNCATED_HEADER'
  | 'INVALID_TIME_RANGE'
  | 'INVALID_PLATFORM'
  | 'INVALID_ORIENTATION'
  | 'SDK_VER_TOO_LONG'
  | 'INVALID_UTF8'
  | 'UNCOMPRESSED_LEN_EXCEEDS_CAP'
  | 'COMPRESSED_LEN_EXCEEDS_CAP'
  | 'LENGTH_MISMATCH'
  | 'TRUNCATED_FRAME'
  | 'TRAILING_BYTES'
  | 'CRC32_MISMATCH'
  | 'DECOMPRESSION_FAILED'
  | 'ZIP_BOMB_DETECTED'
  | 'UNCOMPRESSED_LEN_MISMATCH'
  | 'VARINT_OVERFLOW'
  | 'TRUNCATED_VARINT'
  | 'TRUNCATED_RECORD'
  | 'TRAILING_RECORD_BYTES'
  | 'COLLECTION_LIMIT_EXCEEDED'
  | 'FORBIDDEN_MASKED_TEXT'
  | 'RESERVED_DELTA_MASK_BIT_SET'
  | 'INCONSISTENT_DELTA_FLAGS'
  | 'INVALID_ENUM_VALUE'
  | 'INVALID_NDJSON'
  | 'INVALID_UUID'
  | 'INVALID_RPACK';

export class RtrpError extends Error {
  readonly code: RtrpErrorCode;

  constructor(code: RtrpErrorCode, message: string) {
    super(message);
    this.name = 'RtrpError';
    this.code = code;
  }
}

export interface RtrpFlags {
  readonly compression: RtrpCompressionCode;
  readonly captureMode: RtrpCaptureModeCode;
  readonly hasCrc32: boolean;
  readonly isFinal: boolean;
  readonly hasFullSnapshot: boolean;
  readonly reservedBit: boolean;
}

export interface RtrpHeader {
  readonly version: number;
  readonly flags: RtrpFlags;
  readonly flagsByte: number;
  readonly headerLen: number;
  readonly sessionId: string;
  readonly windowId: string;
  readonly chunkSeq: number;
  readonly baseTsMs: number;
  readonly endTsMs: number;
  readonly platform: RtrpPlatformCode;
  readonly viewportW: number;
  readonly viewportH: number;
  readonly densityX100: number;
  readonly orientation: RtrpOrientationCode;
  readonly sdkVer: string;
  readonly uncompressedLen: number;
  readonly compressedLen: number;
  readonly headerExtension: Uint8Array;
}

export interface RtrpHeaderInspection {
  readonly header: RtrpHeader;
  readonly payloadOffset: number;
  readonly payloadEndOffset: number;
  readonly expectedFrameLength: number;
  readonly crc32Stored: number | undefined;
  readonly crc32Computed: number | undefined;
  readonly crc32Valid: boolean | undefined;
}

export interface WireframeNode {
  readonly nodeId: number;
  readonly parentId: number;
  readonly kind: number;
  readonly flags: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly bgRgba?: number;
  readonly fgRgba?: number;
  readonly borderRgba?: number;
  readonly borderW?: number;
  readonly radiusDp?: number;
  readonly opacity?: number;
  readonly textSid?: number;
  readonly fontSp?: number;
  readonly textStyle?: number;
  readonly scrollX?: number;
  readonly scrollY?: number;
  readonly testIdSid?: number;
  readonly maskReason?: number;
}

export interface WindowSnapshot {
  readonly winId: number;
  readonly winFlags: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly dimAlpha: number;
  readonly nodes: readonly WireframeNode[];
}

export interface WireframeNodeUpdate {
  readonly nodeId: number;
  readonly parentId?: number;
  readonly kind?: number;
  readonly flags?: number;
  readonly pos?: readonly [number, number];
  readonly size?: readonly [number, number];
  readonly bgRgba?: number;
  readonly fgRgba?: number;
  readonly border?: { readonly rgba: number; readonly widthDp: number };
  readonly radiusDp?: number;
  readonly opacity?: number;
  readonly text?: { readonly textSid: number; readonly fontSp: number; readonly style: number };
  readonly scroll?: { readonly x: number; readonly y: number };
  readonly testIdSid?: number;
  readonly maskReason?: number;
}

export interface TouchSwipeDetail {
  readonly endXDp: number;
  readonly endYDp: number;
  readonly direction: SwipeDirectionCode;
}

export interface MaskBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly reason: number;
}

export interface DirtyTile {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly data: Uint8Array;
}

export interface MaskedTextViolation {
  readonly recordIndex: number;
  readonly nodeId: number;
  readonly kind: number;
  readonly flags: number;
  readonly textSid: number;
}

export type RtrpMobileRecord =
  | {
      readonly type: 0x00;
      readonly kind: 'SessionMeta';
      readonly deltaTsMs: number;
      readonly osVerSid: number;
      readonly deviceModelSid: number;
      readonly appVerSid: number;
      readonly totalRamMb: number;
      readonly deviceFlags: number;
      readonly maskPolicy: number;
      readonly clockSkewHintMs: number;
    }
  | {
      readonly type: 0x01;
      readonly kind: 'Keyframe';
      readonly deltaTsMs: number;
      readonly windows: readonly WindowSnapshot[];
    }
  | {
      readonly type: 0x02;
      readonly kind: 'DeltaFrame';
      readonly deltaTsMs: number;
      readonly winId: number;
      readonly removedIds: readonly number[];
      readonly addedNodes: readonly WireframeNode[];
      readonly updatedNodes: readonly WireframeNodeUpdate[];
    }
  | {
      readonly type: 0x03;
      readonly kind: 'TouchEvent';
      readonly deltaTsMs: number;
      readonly phase: TouchPhaseCode;
      readonly pointerId: number;
      readonly xDp: number;
      readonly yDp: number;
      readonly swipe?: TouchSwipeDetail;
      readonly targetNodeId: number;
    }
  | {
      readonly type: 0x04;
      readonly kind: 'ScrollEvent';
      readonly deltaTsMs: number;
      readonly nodeId: number;
      readonly scrollX: number;
      readonly scrollY: number;
      readonly viewportH: number;
      readonly contentH: number;
    }
  | {
      readonly type: 0x05;
      readonly kind: 'NavigationEvent';
      readonly deltaTsMs: number;
      readonly routeSid: number;
      readonly prevRouteSid: number;
      readonly navType: NavigationTypeCode;
    }
  | {
      readonly type: 0x06;
      readonly kind: 'ViewportEvent';
      readonly deltaTsMs: number;
      readonly wDp: number;
      readonly hDp: number;
      readonly orientation: RtrpOrientationCode;
      readonly kbVisible: boolean;
      readonly kbHDp: number;
      readonly safeTop: number;
      readonly safeBottom: number;
    }
  | {
      readonly type: 0x07;
      readonly kind: 'MaskRegion';
      readonly deltaTsMs: number;
      readonly winId: number;
      readonly boxes: readonly MaskBox[];
    }
  | {
      readonly type: 0x08;
      readonly kind: 'DirtyTileFrame';
      readonly deltaTsMs: number;
      readonly winId: number;
      readonly fmt: DirtyTileFormatCode;
      readonly scaleX100: number;
      readonly tiles: readonly DirtyTile[];
    }
  | {
      readonly type: 0x09;
      readonly kind: 'LifecycleEvent';
      readonly deltaTsMs: number;
      readonly state: LifecycleStateCode;
      readonly droppedCount: number;
    }
  | {
      readonly type: 0x0a;
      readonly kind: 'CustomMarker';
      readonly deltaTsMs: number;
      readonly eventUuid: string;
      readonly eventNameSid: number;
    }
  | {
      readonly type: 0x0f;
      readonly kind: 'StringTableAppend';
      readonly deltaTsMs: number;
      readonly strings: readonly string[];
    }
  | {
      readonly type: number;
      readonly kind: 'Unknown';
      readonly deltaTsMs: number;
      readonly rawPayload: Uint8Array;
    };

export interface RrwebEvent {
  readonly type: number;
  readonly timestamp: number;
  readonly data: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface RtrpEncodeInput {
  readonly sessionId: string;
  readonly windowId?: string;
  readonly chunkSeq: number;
  readonly baseTsMs: number;
  readonly endTsMs: number;
  readonly platform: RtrpPlatformCode;
  readonly captureMode: RtrpCaptureModeCode;
  readonly compression: RtrpCompressionCode;
  readonly viewportW: number;
  readonly viewportH: number;
  readonly densityX100?: number;
  readonly orientation?: RtrpOrientationCode;
  readonly sdkVer?: string;
  readonly hasCrc32?: boolean;
  readonly isFinal?: boolean;
  readonly hasFullSnapshot?: boolean;
  readonly headerExtension?: Uint8Array;
  readonly rawPayload?: Uint8Array;
  readonly mobileRecords?: readonly RtrpMobileRecord[];
  readonly rrwebEvents?: readonly RrwebEvent[];
  readonly allowForbiddenMaskedText?: boolean;
}

export interface RtrpDecodeOptions {
  readonly strictFlags?: boolean;
  readonly strictPrivacyInvariant?: boolean;
  readonly allowTrailingBytes?: boolean;
  readonly verifyFzstd?: boolean;
  readonly maxUncompressedLen?: number;
  readonly maxCompressedLen?: number;
}

export interface DecodedRtrpFrame {
  readonly header: RtrpHeader;
  readonly compressedPayload: Uint8Array;
  readonly rawPayload: Uint8Array;
  readonly crc32: number | undefined;
  readonly frameByteLength: number;
  readonly fzstdVerified: boolean;
  readonly mobileRecords?: readonly RtrpMobileRecord[];
  readonly stringTable?: readonly string[];
  readonly privacyViolations: readonly MaskedTextViolation[];
  readonly rrwebEvents?: readonly RrwebEvent[];
}

export interface RtrpStreamFrameEntry {
  readonly frame: DecodedRtrpFrame;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface RtrpStreamResult {
  readonly frames: readonly RtrpStreamFrameEntry[];
  readonly totalBytesConsumed: number;
}

export interface RpackHeader {
  readonly version: number;
  readonly flags: number;
  readonly hasIndexCrc32: boolean;
  readonly createdAtMs: number;
}

export interface RpackIndexEntry {
  readonly sessionId: string;
  readonly windowId: string;
  readonly chunkSeq: number;
  readonly byteLen: number;
  readonly byteOffset: number;
  readonly startTsMs: number;
  readonly endTsMs: number;
  readonly captureMode: RtrpCaptureModeCode;
  readonly compression: RtrpCompressionCode;
  readonly chunkFlags: number;
  readonly hasFullSnapshot: boolean;
  readonly isFinal: boolean;
  readonly platform: RtrpPlatformCode;
  readonly chunkCrc32: number;
}

export interface RpackTail {
  readonly indexOffset: number;
  readonly indexLen: number;
  readonly indexCrc32: number;
  readonly version: number;
}

export interface ParsedRpackContainer {
  readonly header: RpackHeader;
  readonly tail: RpackTail;
  readonly indexEntries: readonly RpackIndexEntry[];
  readonly frames: readonly RtrpStreamFrameEntry[];
  readonly indexCrcValid: boolean;
}

export interface RpackInspectionResult {
  readonly format: 'rpak' | 'rtrp-concat' | 'zstd-wrapped-rtrp' | 'zstd-raw' | 'unknown';
  readonly rawByteLength: number;
  readonly frames: readonly RtrpStreamFrameEntry[];
  readonly sessionIds: readonly string[];
  readonly decompressedBlobs: readonly Uint8Array[];
  readonly fzstdVerified: boolean;
  readonly rpakHeader?: RpackHeader;
  readonly rpakTail?: RpackTail;
  readonly rpakEntries?: readonly RpackIndexEntry[];
  readonly rpakIndexCrcValid?: boolean;
}

export interface CanaryLeak {
  readonly canary: string;
  readonly encoding:
    | 'utf8'
    | 'utf8-lower'
    | 'utf16le'
    | 'base64'
    | 'base64-unpadded'
    | 'url'
    | 'hex';
  readonly layer: string;
  readonly byteOffset: number;
}

export interface CanaryScanResult {
  readonly clean: boolean;
  readonly leaks: readonly CanaryLeak[];
  readonly maskedTextViolations: readonly MaskedTextViolation[];
  readonly layersScanned: number;
}

const utf8Encoder = new TextEncoder();
const utf8DecoderStrict = new TextDecoder('utf-8', { fatal: true });

function makeDataView(u8: Uint8Array): DataView {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

export function computeCrc32(data: Uint8Array): number {
  return zlib.crc32(data) >>> 0;
}

export function generateUuidV7(tsMs = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(Math.max(0, Math.floor(tsMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  // Version 7 (0111)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  // Variant RFC 4122 (10xx)
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidToBytes(uuid: string): Uint8Array {
  if (!UUID_REGEX.test(uuid)) {
    throw new RtrpError('INVALID_UUID', `Invalid UUID string: "${uuid}"`);
  }
  const hex = uuid.replace(/-/g, '');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) {
    throw new RtrpError(
      'INVALID_UUID',
      `Expected 16 bytes for UUID, got ${bytes.byteLength}`,
    );
  }
  const hex: string[] = [];
  for (let i = 0; i < 16; i++) {
    hex.push((bytes[i] ?? 0).toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function encodeUvarint(value: number | bigint, out: number[]): void {
  let v = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  if (v < 0n) {
    throw new RtrpError('VARINT_OVERFLOW', `Cannot encode negative uvarint: ${v.toString()}`);
  }
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

export function decodeUvarint(
  buf: Uint8Array,
  offset: number,
): { readonly value: number; readonly bigintValue: bigint; readonly nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;

  for (let count = 0; count < 10; count++) {
    if (pos >= buf.byteLength) {
      throw new RtrpError('TRUNCATED_VARINT', `Truncated uvarint at offset ${offset}`);
    }
    const b = buf[pos] ?? 0;
    pos += 1;
    if (count === 9 && b > 1) {
      throw new RtrpError('VARINT_OVERFLOW', `uvarint overflow at offset ${offset}`);
    }
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return {
        value: Number(result),
        bigintValue: result,
        nextOffset: pos,
      };
    }
    shift += 7n;
  }

  throw new RtrpError('VARINT_OVERFLOW', `uvarint exceeded 10 bytes at offset ${offset}`);
}

export function encodeSvarint(value: number | bigint, out: number[]): void {
  const n = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  const zigzag = n >= 0n ? n * 2n : -n * 2n - 1n;
  encodeUvarint(zigzag, out);
}

export function decodeSvarint(
  buf: Uint8Array,
  offset: number,
): { readonly value: number; readonly bigintValue: bigint; readonly nextOffset: number } {
  const { bigintValue: u, nextOffset } = decodeUvarint(buf, offset);
  const n = (u & 1n) === 0n ? u >> 1n : -((u >> 1n) + 1n);
  return {
    value: Number(n),
    bigintValue: n,
    nextOffset,
  };
}

function pushU16LE(out: number[], v: number): void {
  out.push(v & 0xff, (v >>> 8) & 0xff);
}

function pushU32LE(out: number[], v: number): void {
  out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function pushUtf8WithUvarintLen(out: number[], text: string, maxByteLen?: number): void {
  const bytes = utf8Encoder.encode(text);
  if (maxByteLen !== undefined && bytes.byteLength > maxByteLen) {
    throw new RtrpError(
      'COLLECTION_LIMIT_EXCEEDED',
      `String byte length ${bytes.byteLength} exceeds cap ${maxByteLen}`,
    );
  }
  encodeUvarint(bytes.byteLength, out);
  for (let i = 0; i < bytes.byteLength; i++) {
    out.push(bytes[i] ?? 0);
  }
}

function readUtf8WithUvarintLen(
  buf: Uint8Array,
  offset: number,
  maxByteLen?: number,
): { readonly text: string; readonly nextOffset: number } {
  const { value: len, nextOffset } = decodeUvarint(buf, offset);
  if (maxByteLen !== undefined && len > maxByteLen) {
    throw new RtrpError(
      'COLLECTION_LIMIT_EXCEEDED',
      `UTF-8 string byte length ${len} exceeds cap ${maxByteLen}`,
    );
  }
  if (nextOffset + len > buf.byteLength) {
    throw new RtrpError('TRUNCATED_RECORD', `Truncated UTF-8 string of length ${len}`);
  }
  const slice = buf.subarray(nextOffset, nextOffset + len);
  try {
    return { text: utf8DecoderStrict.decode(slice), nextOffset: nextOffset + len };
  } catch {
    throw new RtrpError('INVALID_UTF8', 'Invalid UTF-8 bytes inside RTRP record');
  }
}

function encodeWireframeNode(
  node: WireframeNode,
  out: number[],
  allowForbiddenMaskedText: boolean,
): void {
  const isMasked = (node.flags & WireframeNodeFlag.Masked) !== 0;
  const hasText = (node.flags & WireframeNodeFlag.HasText) !== 0;
  if (isMasked && (hasText || node.textSid !== undefined) && !allowForbiddenMaskedText) {
    throw new RtrpError(
      'FORBIDDEN_MASKED_TEXT',
      `WireframeNode ${node.nodeId} violates hard privacy invariant: masked=1 && has_text=1`,
    );
  }

  encodeUvarint(node.nodeId, out);
  encodeUvarint(node.parentId, out);
  out.push(node.kind & 0xff);
  pushU16LE(out, node.flags & 0xffff);
  encodeSvarint(node.x, out);
  encodeSvarint(node.y, out);
  encodeUvarint(node.w, out);
  encodeUvarint(node.h, out);

  if ((node.flags & WireframeNodeFlag.HasBg) !== 0) {
    pushU32LE(out, node.bgRgba ?? 0);
  }
  if ((node.flags & WireframeNodeFlag.HasFg) !== 0) {
    pushU32LE(out, node.fgRgba ?? 0);
  }
  if ((node.flags & WireframeNodeFlag.HasBorder) !== 0) {
    pushU32LE(out, node.borderRgba ?? 0);
    out.push((node.borderW ?? 1) & 0xff);
  }
  if ((node.flags & WireframeNodeFlag.HasRadius) !== 0) {
    out.push((node.radiusDp ?? 0) & 0xff);
  }
  if ((node.flags & WireframeNodeFlag.OpacityLt1) !== 0) {
    out.push((node.opacity ?? 255) & 0xff);
  }
  if (hasText) {
    encodeUvarint(node.textSid ?? 0, out);
    out.push((node.fontSp ?? 14) & 0xff);
    out.push((node.textStyle ?? 0) & 0xff);
  }
  if ((node.flags & WireframeNodeFlag.HasScroll) !== 0) {
    encodeSvarint(node.scrollX ?? 0, out);
    encodeSvarint(node.scrollY ?? 0, out);
  }
  if ((node.flags & WireframeNodeFlag.HasTestId) !== 0) {
    encodeUvarint(node.testIdSid ?? 0, out);
  }
  if ((node.flags & WireframeNodeFlag.HasMaskReason) !== 0) {
    out.push((node.maskReason ?? 0) & 0xff);
  }
}

function decodeWireframeNode(
  buf: Uint8Array,
  offset: number,
  recordIndex: number,
  strictPrivacyInvariant: boolean,
  violations: MaskedTextViolation[],
): { readonly node: WireframeNode; readonly nextOffset: number } {
  const view = makeDataView(buf);
  let pos = offset;

  const nodeIdRes = decodeUvarint(buf, pos);
  pos = nodeIdRes.nextOffset;
  const parentIdRes = decodeUvarint(buf, pos);
  pos = parentIdRes.nextOffset;

  if (pos + 3 > buf.byteLength) {
    throw new RtrpError('TRUNCATED_RECORD', 'Truncated WireframeNode header');
  }
  const kind = buf[pos] ?? 0;
  pos += 1;
  const flags = view.getUint16(pos, true);
  pos += 2;

  const xRes = decodeSvarint(buf, pos);
  pos = xRes.nextOffset;
  const yRes = decodeSvarint(buf, pos);
  pos = yRes.nextOffset;
  const wRes = decodeUvarint(buf, pos);
  pos = wRes.nextOffset;
  const hRes = decodeUvarint(buf, pos);
  pos = hRes.nextOffset;

  let bgRgba: number | undefined;
  let fgRgba: number | undefined;
  let borderRgba: number | undefined;
  let borderW: number | undefined;
  let radiusDp: number | undefined;
  let opacity: number | undefined;
  let textSid: number | undefined;
  let fontSp: number | undefined;
  let textStyle: number | undefined;
  let scrollX: number | undefined;
  let scrollY: number | undefined;
  let testIdSid: number | undefined;
  let maskReason: number | undefined;

  if ((flags & WireframeNodeFlag.HasBg) !== 0) {
    if (pos + 4 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated bgRgba');
    bgRgba = view.getUint32(pos, true);
    pos += 4;
  }
  if ((flags & WireframeNodeFlag.HasFg) !== 0) {
    if (pos + 4 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated fgRgba');
    fgRgba = view.getUint32(pos, true);
    pos += 4;
  }
  if ((flags & WireframeNodeFlag.HasBorder) !== 0) {
    if (pos + 5 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated border');
    borderRgba = view.getUint32(pos, true);
    borderW = buf[pos + 4] ?? 0;
    pos += 5;
  }
  if ((flags & WireframeNodeFlag.HasRadius) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated radiusDp');
    radiusDp = buf[pos] ?? 0;
    pos += 1;
  }
  if ((flags & WireframeNodeFlag.OpacityLt1) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated opacity');
    opacity = buf[pos] ?? 0;
    pos += 1;
  }

  const isMasked = (flags & WireframeNodeFlag.Masked) !== 0;
  const hasText = (flags & WireframeNodeFlag.HasText) !== 0;

  if (hasText) {
    const textSidRes = decodeUvarint(buf, pos);
    pos = textSidRes.nextOffset;
    if (pos + 2 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated text metadata');
    const parsedFontSp = buf[pos] ?? 0;
    const parsedTextStyle = buf[pos + 1] ?? 0;
    pos += 2;

    if (isMasked) {
      if (strictPrivacyInvariant) {
        throw new RtrpError(
          'FORBIDDEN_MASKED_TEXT',
          `Decoded WireframeNode ${nodeIdRes.value} has forbidden masked=1 && has_text=1 (textSid=${textSidRes.value})`,
        );
      }
      violations.push({
        recordIndex,
        nodeId: nodeIdRes.value,
        kind,
        flags,
        textSid: textSidRes.value,
      });
    } else {
      textSid = textSidRes.value;
      fontSp = parsedFontSp;
      textStyle = parsedTextStyle;
    }
  }

  if ((flags & WireframeNodeFlag.HasScroll) !== 0) {
    const sx = decodeSvarint(buf, pos);
    pos = sx.nextOffset;
    const sy = decodeSvarint(buf, pos);
    pos = sy.nextOffset;
    scrollX = sx.value;
    scrollY = sy.value;
  }
  if ((flags & WireframeNodeFlag.HasTestId) !== 0) {
    const tid = decodeUvarint(buf, pos);
    pos = tid.nextOffset;
    testIdSid = tid.value;
  }
  if ((flags & WireframeNodeFlag.HasMaskReason) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated maskReason');
    maskReason = buf[pos] ?? 0;
    pos += 1;
  }

  const cleanedFlags = isMasked ? flags & ~WireframeNodeFlag.HasText : flags;

  return {
    node: {
      nodeId: nodeIdRes.value,
      parentId: parentIdRes.value,
      kind,
      flags: cleanedFlags,
      x: xRes.value,
      y: yRes.value,
      w: wRes.value,
      h: hRes.value,
      bgRgba,
      fgRgba,
      borderRgba,
      borderW,
      radiusDp,
      opacity,
      textSid,
      fontSp,
      textStyle,
      scrollX,
      scrollY,
      testIdSid,
      maskReason,
    },
    nextOffset: pos,
  };
}

const DELTA_OPTIONAL_FLAG_CHECKS: ReadonlyArray<{
  readonly chgBit: number;
  readonly chgName: string;
  readonly flagBit: number;
  readonly flagName: string;
}> = [
  { chgBit: DeltaChangeMask.Bg, chgName: 'CHG_BG', flagBit: WireframeNodeFlag.HasBg, flagName: 'NODE_FLAG_HAS_BG' },
  { chgBit: DeltaChangeMask.Fg, chgName: 'CHG_FG', flagBit: WireframeNodeFlag.HasFg, flagName: 'NODE_FLAG_HAS_FG' },
  { chgBit: DeltaChangeMask.Border, chgName: 'CHG_BORDER', flagBit: WireframeNodeFlag.HasBorder, flagName: 'NODE_FLAG_HAS_BORDER' },
  { chgBit: DeltaChangeMask.Radius, chgName: 'CHG_RADIUS', flagBit: WireframeNodeFlag.HasRadius, flagName: 'NODE_FLAG_HAS_RADIUS' },
  { chgBit: DeltaChangeMask.Opacity, chgName: 'CHG_OPACITY', flagBit: WireframeNodeFlag.OpacityLt1, flagName: 'NODE_FLAG_OPACITY_LT_1' },
  { chgBit: DeltaChangeMask.Text, chgName: 'CHG_TEXT', flagBit: WireframeNodeFlag.HasText, flagName: 'NODE_FLAG_HAS_TEXT' },
  { chgBit: DeltaChangeMask.Scroll, chgName: 'CHG_SCROLL', flagBit: WireframeNodeFlag.HasScroll, flagName: 'NODE_FLAG_HAS_SCROLL' },
  { chgBit: DeltaChangeMask.TestId, chgName: 'CHG_TEST_ID', flagBit: WireframeNodeFlag.HasTestId, flagName: 'NODE_FLAG_HAS_TEST_ID' },
  { chgBit: DeltaChangeMask.MaskReason, chgName: 'CHG_MASK_REASON', flagBit: WireframeNodeFlag.HasMaskReason, flagName: 'NODE_FLAG_HAS_MASK_REASON' },
];

function assertDeltaOptionalFlagConsistency(
  nodeId: number,
  flags: number,
  effectiveMask: number,
  skipTextCheck = false,
): void {
  for (const check of DELTA_OPTIONAL_FLAG_CHECKS) {
    if (skipTextCheck && check.chgBit === DeltaChangeMask.Text) {
      continue;
    }
    if ((effectiveMask & check.chgBit) !== 0 && (flags & check.flagBit) === 0) {
      throw new RtrpError(
        'INCONSISTENT_DELTA_FLAGS',
        `DeltaFrame NodeUpdate ${nodeId} sets ${check.chgName} while CHG_FLAGS has ${check.flagName}=0`,
      );
    }
  }
}

function encodeNodeUpdate(
  update: WireframeNodeUpdate,
  out: number[],
  allowForbiddenMaskedText: boolean,
): void {
  let mask = 0;
  if (update.parentId !== undefined) mask |= DeltaChangeMask.Parent;
  if (update.kind !== undefined) mask |= DeltaChangeMask.Kind;
  if (update.flags !== undefined) mask |= DeltaChangeMask.Flags;
  if (update.pos !== undefined) mask |= DeltaChangeMask.Pos;
  if (update.size !== undefined) mask |= DeltaChangeMask.Size;
  if (update.bgRgba !== undefined) mask |= DeltaChangeMask.Bg;
  if (update.fgRgba !== undefined) mask |= DeltaChangeMask.Fg;
  if (update.border !== undefined) mask |= DeltaChangeMask.Border;
  if (update.radiusDp !== undefined) mask |= DeltaChangeMask.Radius;
  if (update.opacity !== undefined) mask |= DeltaChangeMask.Opacity;
  if (update.text !== undefined) mask |= DeltaChangeMask.Text;
  if (update.scroll !== undefined) mask |= DeltaChangeMask.Scroll;
  if (update.testIdSid !== undefined) mask |= DeltaChangeMask.TestId;
  if (update.maskReason !== undefined) mask |= DeltaChangeMask.MaskReason;

  if (update.flags !== undefined) {
    const isMasked = (update.flags & WireframeNodeFlag.Masked) !== 0;
    const hasTextFlag = (update.flags & WireframeNodeFlag.HasText) !== 0;
    const hasChgText = update.text !== undefined;
    if (isMasked && (hasTextFlag || hasChgText) && !allowForbiddenMaskedText) {
      throw new RtrpError(
        'FORBIDDEN_MASKED_TEXT',
        `DeltaFrame NodeUpdate ${update.nodeId} violates privacy invariant: masked=1 with text`,
      );
    }
    assertDeltaOptionalFlagConsistency(
      update.nodeId,
      update.flags,
      mask,
      isMasked && allowForbiddenMaskedText,
    );
  }

  encodeUvarint(update.nodeId, out);
  pushU16LE(out, mask);

  if (update.parentId !== undefined) encodeUvarint(update.parentId, out);
  if (update.kind !== undefined) out.push(update.kind & 0xff);
  if (update.flags !== undefined) pushU16LE(out, update.flags & 0xffff);
  if (update.pos !== undefined) {
    encodeSvarint(update.pos[0], out);
    encodeSvarint(update.pos[1], out);
  }
  if (update.size !== undefined) {
    encodeUvarint(update.size[0], out);
    encodeUvarint(update.size[1], out);
  }
  if (update.bgRgba !== undefined) pushU32LE(out, update.bgRgba);
  if (update.fgRgba !== undefined) pushU32LE(out, update.fgRgba);
  if (update.border !== undefined) {
    pushU32LE(out, update.border.rgba);
    out.push(update.border.widthDp & 0xff);
  }
  if (update.radiusDp !== undefined) out.push(update.radiusDp & 0xff);
  if (update.opacity !== undefined) out.push(update.opacity & 0xff);
  if (update.text !== undefined) {
    encodeUvarint(update.text.textSid, out);
    out.push(update.text.fontSp & 0xff);
    out.push(update.text.style & 0xff);
  }
  if (update.scroll !== undefined) {
    encodeSvarint(update.scroll.x, out);
    encodeSvarint(update.scroll.y, out);
  }
  if (update.testIdSid !== undefined) encodeUvarint(update.testIdSid, out);
  if (update.maskReason !== undefined) out.push(update.maskReason & 0xff);
}

function decodeNodeUpdate(
  buf: Uint8Array,
  offset: number,
  recordIndex: number,
  strictPrivacyInvariant: boolean,
  violations: MaskedTextViolation[],
): { readonly update: WireframeNodeUpdate; readonly nextOffset: number } {
  const view = makeDataView(buf);
  let pos = offset;

  const nodeIdRes = decodeUvarint(buf, pos);
  pos = nodeIdRes.nextOffset;
  if (pos + 2 > buf.byteLength) {
    throw new RtrpError('TRUNCATED_RECORD', 'Truncated DeltaFrame NodeUpdate changed_mask');
  }
  const mask = view.getUint16(pos, true);
  pos += 2;

  if ((mask & DeltaChangeMask.ReservedMask) !== 0) {
    throw new RtrpError(
      'RESERVED_DELTA_MASK_BIT_SET',
      `DeltaFrame NodeUpdate ${nodeIdRes.value} has reserved changed_mask bits set (0x${mask.toString(16)})`,
    );
  }

  let parentId: number | undefined;
  let kind: number | undefined;
  let flags: number | undefined;
  let posTuple: readonly [number, number] | undefined;
  let sizeTuple: readonly [number, number] | undefined;
  let bgRgba: number | undefined;
  let fgRgba: number | undefined;
  let border: { readonly rgba: number; readonly widthDp: number } | undefined;
  let radiusDp: number | undefined;
  let opacity: number | undefined;
  let text: { readonly textSid: number; readonly fontSp: number; readonly style: number } | undefined;
  let scroll: { readonly x: number; readonly y: number } | undefined;
  let testIdSid: number | undefined;
  let maskReason: number | undefined;

  if ((mask & DeltaChangeMask.Parent) !== 0) {
    const r = decodeUvarint(buf, pos);
    parentId = r.value;
    pos = r.nextOffset;
  }
  if ((mask & DeltaChangeMask.Kind) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate kind');
    kind = buf[pos] ?? 0;
    pos += 1;
  }
  if ((mask & DeltaChangeMask.Flags) !== 0) {
    if (pos + 2 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate flags');
    flags = view.getUint16(pos, true);
    pos += 2;
  }
  if ((mask & DeltaChangeMask.Pos) !== 0) {
    const xr = decodeSvarint(buf, pos);
    pos = xr.nextOffset;
    const yr = decodeSvarint(buf, pos);
    pos = yr.nextOffset;
    posTuple = [xr.value, yr.value];
  }
  if ((mask & DeltaChangeMask.Size) !== 0) {
    const wr = decodeUvarint(buf, pos);
    pos = wr.nextOffset;
    const hr = decodeUvarint(buf, pos);
    pos = hr.nextOffset;
    sizeTuple = [wr.value, hr.value];
  }
  if ((mask & DeltaChangeMask.Bg) !== 0) {
    if (pos + 4 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate bg');
    bgRgba = view.getUint32(pos, true);
    pos += 4;
  }
  if ((mask & DeltaChangeMask.Fg) !== 0) {
    if (pos + 4 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate fg');
    fgRgba = view.getUint32(pos, true);
    pos += 4;
  }
  if ((mask & DeltaChangeMask.Border) !== 0) {
    if (pos + 5 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate border');
    border = { rgba: view.getUint32(pos, true), widthDp: buf[pos + 4] ?? 0 };
    pos += 5;
  }
  if ((mask & DeltaChangeMask.Radius) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate radius');
    radiusDp = buf[pos] ?? 0;
    pos += 1;
  }
  if ((mask & DeltaChangeMask.Opacity) !== 0) {
    if (pos + 1 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate opacity');
    opacity = buf[pos] ?? 0;
    pos += 1;
  }
  if ((mask & DeltaChangeMask.Text) !== 0) {
    const sidRes = decodeUvarint(buf, pos);
    pos = sidRes.nextOffset;
    if (pos + 2 > buf.byteLength) throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate text');
    text = {
      textSid: sidRes.value,
      fontSp: buf[pos] ?? 0,
      style: buf[pos + 1] ?? 0,
    };
    pos += 2;
  }
  if ((mask & DeltaChangeMask.Scroll) !== 0) {
    const sx = decodeSvarint(buf, pos);
    pos = sx.nextOffset;
    const sy = decodeSvarint(buf, pos);
    pos = sy.nextOffset;
    scroll = { x: sx.value, y: sy.value };
  }
  if ((mask & DeltaChangeMask.TestId) !== 0) {
    const tid = decodeUvarint(buf, pos);
    testIdSid = tid.value;
    pos = tid.nextOffset;
  }
  if ((mask & DeltaChangeMask.MaskReason) !== 0) {
    if (pos + 1 > buf.byteLength) {
      throw new RtrpError('TRUNCATED_RECORD', 'Truncated NodeUpdate maskReason');
    }
    maskReason = buf[pos] ?? 0;
    pos += 1;
  }

  // Enforce hard privacy & consistency invariants per docs/protocol.md § 4.5
  if (flags !== undefined) {
    let effectiveMask = mask;
    const isMasked = (flags & WireframeNodeFlag.Masked) !== 0;
    const hasTextFlag = (flags & WireframeNodeFlag.HasText) !== 0;
    const hasChgText = text !== undefined;
    if (isMasked && (hasTextFlag || hasChgText)) {
      if (strictPrivacyInvariant) {
        throw new RtrpError(
          'FORBIDDEN_MASKED_TEXT',
          `Decoded DeltaFrame NodeUpdate ${nodeIdRes.value} has forbidden masked=1 with text`,
        );
      }
      violations.push({
        recordIndex,
        nodeId: nodeIdRes.value,
        kind: kind ?? 0,
        flags,
        textSid: text?.textSid ?? 0,
      });
      flags = flags & ~WireframeNodeFlag.HasText;
      text = undefined;
      effectiveMask = effectiveMask & ~DeltaChangeMask.Text;
    }
    assertDeltaOptionalFlagConsistency(nodeIdRes.value, flags, effectiveMask);
  }

  return {
    update: {
      nodeId: nodeIdRes.value,
      parentId,
      kind,
      flags,
      pos: posTuple,
      size: sizeTuple,
      bgRgba,
      fgRgba,
      border,
      radiusDp,
      opacity,
      text,
      scroll,
      testIdSid,
      maskReason,
    },
    nextOffset: pos,
  };
}

export function encodeMobileRecords(
  records: readonly RtrpMobileRecord[],
  opts: { readonly allowForbiddenMaskedText?: boolean } = {},
): Uint8Array {
  if (records.length > RTRP_MAX_RECORDS_PER_CHUNK) {
    throw new RtrpError(
      'COLLECTION_LIMIT_EXCEEDED',
      `Record count ${records.length} exceeds cap ${RTRP_MAX_RECORDS_PER_CHUNK}`,
    );
  }
  const allowForbidden = opts.allowForbiddenMaskedText ?? false;
  const out: number[] = [];

  for (const rec of records) {
    const payload: number[] = [];

    switch (rec.kind) {
      case 'SessionMeta': {
        encodeUvarint(rec.osVerSid, payload);
        encodeUvarint(rec.deviceModelSid, payload);
        encodeUvarint(rec.appVerSid, payload);
        encodeUvarint(rec.totalRamMb, payload);
        payload.push(rec.deviceFlags & 0xff);
        payload.push(rec.maskPolicy & 0xff);
        encodeSvarint(rec.clockSkewHintMs, payload);
        break;
      }
      case 'Keyframe': {
        if (rec.windows.length > RTRP_MAX_WINDOWS_PER_KEYFRAME) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `Keyframe window_count ${rec.windows.length} exceeds cap ${RTRP_MAX_WINDOWS_PER_KEYFRAME}`,
          );
        }
        encodeUvarint(rec.windows.length, payload);
        for (const win of rec.windows) {
          const isSecure = (win.winFlags & WindowFlag.IsSecure) !== 0;
          if (isSecure && win.nodes.length > 0 && !allowForbidden) {
            throw new RtrpError(
              'FORBIDDEN_MASKED_TEXT',
              `WindowSnapshot ${win.winId} violates hard privacy invariant: WIN_FLAG_SECURE with node_count=${win.nodes.length}`,
            );
          }
          if (win.nodes.length > RTRP_MAX_NODES_PER_WINDOW) {
            throw new RtrpError(
              'COLLECTION_LIMIT_EXCEEDED',
              `WindowSnapshot node_count ${win.nodes.length} exceeds cap ${RTRP_MAX_NODES_PER_WINDOW}`,
            );
          }
          encodeUvarint(win.winId, payload);
          payload.push(win.winFlags & 0xff);
          encodeSvarint(win.x, payload);
          encodeSvarint(win.y, payload);
          encodeUvarint(win.w, payload);
          encodeUvarint(win.h, payload);
          payload.push(win.dimAlpha & 0xff);
          encodeUvarint(win.nodes.length, payload);
          for (const node of win.nodes) {
            encodeWireframeNode(node, payload, allowForbidden);
          }
        }
        break;
      }
      case 'DeltaFrame': {
        if (
          rec.removedIds.length > RTRP_MAX_NODES_PER_WINDOW ||
          rec.addedNodes.length > RTRP_MAX_NODES_PER_WINDOW ||
          rec.updatedNodes.length > RTRP_MAX_NODES_PER_WINDOW
        ) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            'DeltaFrame collection exceeds MAX_NODES_PER_WINDOW',
          );
        }
        encodeUvarint(rec.winId, payload);
        encodeUvarint(rec.removedIds.length, payload);
        for (const id of rec.removedIds) {
          encodeUvarint(id, payload);
        }
        encodeUvarint(rec.addedNodes.length, payload);
        for (const node of rec.addedNodes) {
          encodeWireframeNode(node, payload, allowForbidden);
        }
        encodeUvarint(rec.updatedNodes.length, payload);
        for (const upd of rec.updatedNodes) {
          encodeNodeUpdate(upd, payload, allowForbidden);
        }
        break;
      }
      case 'TouchEvent': {
        if (rec.phase < 0 || rec.phase > 6) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid TouchEvent phase: ${rec.phase}`);
        }
        payload.push(rec.phase & 0xff);
        payload.push(rec.pointerId & 0xff);
        encodeSvarint(rec.xDp, payload);
        encodeSvarint(rec.yDp, payload);
        if (rec.phase === TouchPhase.Swipe) {
          if (rec.swipe === undefined) {
            throw new RtrpError(
              'INVALID_ENUM_VALUE',
              'TouchEvent with phase=Swipe (6) requires swipe coordinates and direction',
            );
          }
          if (rec.swipe.direction < 0 || rec.swipe.direction > 3) {
            throw new RtrpError(
              'INVALID_ENUM_VALUE',
              `Invalid TouchEvent swipe direction: ${rec.swipe.direction}`,
            );
          }
          encodeSvarint(rec.swipe.endXDp, payload);
          encodeSvarint(rec.swipe.endYDp, payload);
          payload.push(rec.swipe.direction & 0xff);
        }
        encodeUvarint(rec.targetNodeId, payload);
        break;
      }
      case 'ScrollEvent': {
        encodeUvarint(rec.nodeId, payload);
        encodeSvarint(rec.scrollX, payload);
        encodeSvarint(rec.scrollY, payload);
        encodeUvarint(rec.viewportH, payload);
        encodeUvarint(rec.contentH, payload);
        break;
      }
      case 'NavigationEvent': {
        if (rec.navType < 0 || rec.navType > 5) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid NavigationEvent navType: ${rec.navType}`);
        }
        encodeUvarint(rec.routeSid, payload);
        encodeUvarint(rec.prevRouteSid, payload);
        payload.push(rec.navType & 0xff);
        break;
      }
      case 'ViewportEvent': {
        if (rec.orientation < 0 || rec.orientation > 3) {
          throw new RtrpError('INVALID_ORIENTATION', `Invalid ViewportEvent orientation: ${rec.orientation}`);
        }
        pushU16LE(payload, rec.wDp);
        pushU16LE(payload, rec.hDp);
        payload.push(rec.orientation & 0xff);
        payload.push(rec.kbVisible ? 1 : 0);
        pushU16LE(payload, rec.kbHDp);
        payload.push(rec.safeTop & 0xff);
        payload.push(rec.safeBottom & 0xff);
        break;
      }
      case 'MaskRegion': {
        if (rec.boxes.length > RTRP_MAX_MASK_REGIONS_PER_RECORD) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `MaskRegion count ${rec.boxes.length} exceeds cap ${RTRP_MAX_MASK_REGIONS_PER_RECORD}`,
          );
        }
        encodeUvarint(rec.winId, payload);
        encodeUvarint(rec.boxes.length, payload);
        for (const box of rec.boxes) {
          encodeSvarint(box.x, payload);
          encodeSvarint(box.y, payload);
          encodeUvarint(box.w, payload);
          encodeUvarint(box.h, payload);
          payload.push(box.reason & 0xff);
        }
        break;
      }
      case 'DirtyTileFrame': {
        if (rec.fmt !== DirtyTileFormat.Webp && rec.fmt !== DirtyTileFormat.Png) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid DirtyTileFrame fmt: ${rec.fmt}`);
        }
        if (rec.tiles.length > RTRP_MAX_TILES_PER_FRAME) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `DirtyTileFrame tile_count ${rec.tiles.length} exceeds cap ${RTRP_MAX_TILES_PER_FRAME}`,
          );
        }
        encodeUvarint(rec.winId, payload);
        payload.push(rec.fmt & 0xff);
        pushU16LE(payload, rec.scaleX100);
        encodeUvarint(rec.tiles.length, payload);
        for (const tile of rec.tiles) {
          pushU16LE(payload, tile.x);
          pushU16LE(payload, tile.y);
          pushU16LE(payload, tile.w);
          pushU16LE(payload, tile.h);
          encodeUvarint(tile.data.byteLength, payload);
          for (let i = 0; i < tile.data.byteLength; i++) {
            payload.push(tile.data[i] ?? 0);
          }
        }
        break;
      }
      case 'LifecycleEvent': {
        if (rec.state < 0 || rec.state > 7) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid LifecycleEvent state: ${rec.state}`);
        }
        payload.push(rec.state & 0xff);
        encodeUvarint(rec.droppedCount, payload);
        break;
      }
      case 'CustomMarker': {
        const uuidBytes = uuidToBytes(rec.eventUuid);
        for (let i = 0; i < 16; i++) {
          payload.push(uuidBytes[i] ?? 0);
        }
        encodeUvarint(rec.eventNameSid, payload);
        break;
      }
      case 'StringTableAppend': {
        if (rec.strings.length > RTRP_MAX_STRINGS_PER_APPEND) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `StringTableAppend count ${rec.strings.length} exceeds cap ${RTRP_MAX_STRINGS_PER_APPEND}`,
          );
        }
        encodeUvarint(rec.strings.length, payload);
        for (const str of rec.strings) {
          pushUtf8WithUvarintLen(payload, str, RTRP_MAX_STRING_BYTE_LEN);
        }
        break;
      }
      case 'Unknown': {
        for (let i = 0; i < rec.rawPayload.byteLength; i++) {
          payload.push(rec.rawPayload[i] ?? 0);
        }
        break;
      }
    }

    out.push(rec.type & 0xff);
    encodeUvarint(rec.deltaTsMs, out);
    encodeUvarint(payload.length, out);
    for (let i = 0; i < payload.length; i++) {
      out.push(payload[i] ?? 0);
    }
  }

  return new Uint8Array(out);
}

export function decodeMobileRecords(
  bytes: Uint8Array,
  opts: { readonly strictPrivacyInvariant?: boolean } = {},
): {
  readonly records: RtrpMobileRecord[];
  readonly stringTable: string[];
  readonly privacyViolations: MaskedTextViolation[];
} {
  const strictPrivacy = opts.strictPrivacyInvariant ?? true;
  const records: RtrpMobileRecord[] = [];
  // Per docs/protocol.md § 4.5 (0x0F StringTableAppend): sid=0 is ALWAYS ""; appended strings start at sid=1, 2, ...
  const stringTable: string[] = [''];
  const privacyViolations: MaskedTextViolation[] = [];

  let offset = 0;
  let recordIndex = 0;

  while (offset < bytes.byteLength) {
    if (recordIndex >= RTRP_MAX_RECORDS_PER_CHUNK) {
      throw new RtrpError(
        'COLLECTION_LIMIT_EXCEEDED',
        `Record count exceeds cap ${RTRP_MAX_RECORDS_PER_CHUNK}`,
      );
    }
    const recType = bytes[offset] ?? 0;
    offset += 1;
    const deltaRes = decodeUvarint(bytes, offset);
    offset = deltaRes.nextOffset;
    const lenRes = decodeUvarint(bytes, offset);
    offset = lenRes.nextOffset;

    if (offset + lenRes.value > bytes.byteLength) {
      throw new RtrpError(
        'TRUNCATED_RECORD',
        `Record #${recordIndex} (type 0x${recType.toString(16)}) declares payload_len=${lenRes.value} exceeding remaining ${bytes.byteLength - offset} bytes`,
      );
    }

    const payload = bytes.subarray(offset, offset + lenRes.value);
    offset += lenRes.value;

    const pView = makeDataView(payload);
    let pPos = 0;
    let isKnown = true;

    switch (recType) {
      case RtrpRecordType.SessionMeta: {
        const osVerSid = decodeUvarint(payload, pPos);
        pPos = osVerSid.nextOffset;
        const deviceModelSid = decodeUvarint(payload, pPos);
        pPos = deviceModelSid.nextOffset;
        const appVerSid = decodeUvarint(payload, pPos);
        pPos = appVerSid.nextOffset;
        const totalRamMb = decodeUvarint(payload, pPos);
        pPos = totalRamMb.nextOffset;
        if (pPos + 2 > payload.byteLength) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated SessionMeta flags');
        }
        const deviceFlags = payload[pPos] ?? 0;
        const maskPolicy = payload[pPos + 1] ?? 0;
        pPos += 2;
        const skew = decodeSvarint(payload, pPos);
        pPos = skew.nextOffset;
        records.push({
          type: 0x00,
          kind: 'SessionMeta',
          deltaTsMs: deltaRes.value,
          osVerSid: osVerSid.value,
          deviceModelSid: deviceModelSid.value,
          appVerSid: appVerSid.value,
          totalRamMb: totalRamMb.value,
          deviceFlags,
          maskPolicy,
          clockSkewHintMs: skew.value,
        });
        break;
      }
      case RtrpRecordType.Keyframe: {
        const winCountRes = decodeUvarint(payload, pPos);
        pPos = winCountRes.nextOffset;
        if (winCountRes.value > RTRP_MAX_WINDOWS_PER_KEYFRAME) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `Keyframe window_count ${winCountRes.value} exceeds cap ${RTRP_MAX_WINDOWS_PER_KEYFRAME}`,
          );
        }
        const windows: WindowSnapshot[] = [];
        for (let wIdx = 0; wIdx < winCountRes.value; wIdx++) {
          const winIdRes = decodeUvarint(payload, pPos);
          pPos = winIdRes.nextOffset;
          if (pPos + 1 > payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated WindowSnapshot win_flags');
          }
          const winFlags = payload[pPos] ?? 0;
          pPos += 1;
          const xRes = decodeSvarint(payload, pPos);
          pPos = xRes.nextOffset;
          const yRes = decodeSvarint(payload, pPos);
          pPos = yRes.nextOffset;
          const wRes = decodeUvarint(payload, pPos);
          pPos = wRes.nextOffset;
          const hRes = decodeUvarint(payload, pPos);
          pPos = hRes.nextOffset;
          if (pPos + 1 > payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated WindowSnapshot dim_alpha');
          }
          const dimAlpha = payload[pPos] ?? 0;
          pPos += 1;
          const nodeCountRes = decodeUvarint(payload, pPos);
          pPos = nodeCountRes.nextOffset;
          if (nodeCountRes.value > RTRP_MAX_NODES_PER_WINDOW) {
            throw new RtrpError(
              'COLLECTION_LIMIT_EXCEEDED',
              `WindowSnapshot node_count ${nodeCountRes.value} exceeds cap ${RTRP_MAX_NODES_PER_WINDOW}`,
            );
          }

          const isSecure = (winFlags & WindowFlag.IsSecure) !== 0;
          if (isSecure && nodeCountRes.value > 0) {
            if (strictPrivacy) {
              throw new RtrpError(
                'FORBIDDEN_MASKED_TEXT',
                `Decoded Keyframe WindowSnapshot ${winIdRes.value} violates privacy invariant: WIN_FLAG_SECURE with node_count=${nodeCountRes.value}`,
              );
            }
            privacyViolations.push({
              recordIndex,
              nodeId: 0,
              kind: 0,
              flags: winFlags,
              textSid: 0,
            });
          }

          const nodes: WireframeNode[] = [];
          for (let nIdx = 0; nIdx < nodeCountRes.value; nIdx++) {
            const nRes = decodeWireframeNode(
              payload,
              pPos,
              recordIndex,
              strictPrivacy,
              privacyViolations,
            );
            nodes.push(nRes.node);
            pPos = nRes.nextOffset;
          }
          windows.push({
            winId: winIdRes.value,
            winFlags,
            x: xRes.value,
            y: yRes.value,
            w: wRes.value,
            h: hRes.value,
            dimAlpha,
            nodes: isSecure ? [] : nodes,
          });
        }
        records.push({
          type: 0x01,
          kind: 'Keyframe',
          deltaTsMs: deltaRes.value,
          windows,
        });
        break;
      }
      case RtrpRecordType.DeltaFrame: {
        const winIdRes = decodeUvarint(payload, pPos);
        pPos = winIdRes.nextOffset;

        const removedCount = decodeUvarint(payload, pPos);
        pPos = removedCount.nextOffset;
        if (removedCount.value > RTRP_MAX_NODES_PER_WINDOW) {
          throw new RtrpError('COLLECTION_LIMIT_EXCEEDED', 'DeltaFrame removed_count exceeds cap');
        }
        const removedIds: number[] = [];
        for (let i = 0; i < removedCount.value; i++) {
          const idRes = decodeUvarint(payload, pPos);
          removedIds.push(idRes.value);
          pPos = idRes.nextOffset;
        }

        const addedCount = decodeUvarint(payload, pPos);
        pPos = addedCount.nextOffset;
        if (addedCount.value > RTRP_MAX_NODES_PER_WINDOW) {
          throw new RtrpError('COLLECTION_LIMIT_EXCEEDED', 'DeltaFrame added_count exceeds cap');
        }
        const addedNodes: WireframeNode[] = [];
        for (let i = 0; i < addedCount.value; i++) {
          const nRes = decodeWireframeNode(
            payload,
            pPos,
            recordIndex,
            strictPrivacy,
            privacyViolations,
          );
          addedNodes.push(nRes.node);
          pPos = nRes.nextOffset;
        }

        const updatedCount = decodeUvarint(payload, pPos);
        pPos = updatedCount.nextOffset;
        if (updatedCount.value > RTRP_MAX_NODES_PER_WINDOW) {
          throw new RtrpError('COLLECTION_LIMIT_EXCEEDED', 'DeltaFrame updated_count exceeds cap');
        }
        const updatedNodes: WireframeNodeUpdate[] = [];
        for (let i = 0; i < updatedCount.value; i++) {
          const uRes = decodeNodeUpdate(
            payload,
            pPos,
            recordIndex,
            strictPrivacy,
            privacyViolations,
          );
          updatedNodes.push(uRes.update);
          pPos = uRes.nextOffset;
        }

        records.push({
          type: 0x02,
          kind: 'DeltaFrame',
          deltaTsMs: deltaRes.value,
          winId: winIdRes.value,
          removedIds,
          addedNodes,
          updatedNodes,
        });
        break;
      }
      case RtrpRecordType.TouchEvent: {
        if (payload.byteLength < 2) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated TouchEvent');
        }
        const phaseRaw = payload[0] ?? 0;
        if (phaseRaw > 6) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid TouchEvent phase: ${phaseRaw}`);
        }
        const pointerId = payload[1] ?? 0;
        pPos = 2;
        const xRes = decodeSvarint(payload, pPos);
        pPos = xRes.nextOffset;
        const yRes = decodeSvarint(payload, pPos);
        pPos = yRes.nextOffset;

        let swipe: TouchSwipeDetail | undefined;
        if (phaseRaw === TouchPhase.Swipe) {
          const endXRes = decodeSvarint(payload, pPos);
          pPos = endXRes.nextOffset;
          const endYRes = decodeSvarint(payload, pPos);
          pPos = endYRes.nextOffset;
          if (pPos >= payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated TouchEvent swipe direction');
          }
          const dirRaw = payload[pPos] ?? 0;
          pPos += 1;
          if (dirRaw > 3) {
            throw new RtrpError('INVALID_ENUM_VALUE', `Invalid TouchEvent swipe direction: ${dirRaw}`);
          }
          swipe = {
            endXDp: endXRes.value,
            endYDp: endYRes.value,
            direction: dirRaw as SwipeDirectionCode,
          };
        }

        const targetNodeId = decodeUvarint(payload, pPos);
        pPos = targetNodeId.nextOffset;

        records.push({
          type: 0x03,
          kind: 'TouchEvent',
          deltaTsMs: deltaRes.value,
          phase: phaseRaw as TouchPhaseCode,
          pointerId,
          xDp: xRes.value,
          yDp: yRes.value,
          swipe,
          targetNodeId: targetNodeId.value,
        });
        break;
      }
      case RtrpRecordType.ScrollEvent: {
        const nodeId = decodeUvarint(payload, pPos);
        pPos = nodeId.nextOffset;
        const sx = decodeSvarint(payload, pPos);
        pPos = sx.nextOffset;
        const sy = decodeSvarint(payload, pPos);
        pPos = sy.nextOffset;
        const viewportH = decodeUvarint(payload, pPos);
        pPos = viewportH.nextOffset;
        const contentH = decodeUvarint(payload, pPos);
        pPos = contentH.nextOffset;
        records.push({
          type: 0x04,
          kind: 'ScrollEvent',
          deltaTsMs: deltaRes.value,
          nodeId: nodeId.value,
          scrollX: sx.value,
          scrollY: sy.value,
          viewportH: viewportH.value,
          contentH: contentH.value,
        });
        break;
      }
      case RtrpRecordType.NavigationEvent: {
        const routeSid = decodeUvarint(payload, pPos);
        pPos = routeSid.nextOffset;
        const prevRouteSid = decodeUvarint(payload, pPos);
        pPos = prevRouteSid.nextOffset;
        if (pPos >= payload.byteLength) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated NavigationEvent nav_type');
        }
        const navTypeRaw = payload[pPos] ?? 0;
        pPos += 1;
        if (navTypeRaw > 5) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid NavigationEvent nav_type: ${navTypeRaw}`);
        }
        records.push({
          type: 0x05,
          kind: 'NavigationEvent',
          deltaTsMs: deltaRes.value,
          routeSid: routeSid.value,
          prevRouteSid: prevRouteSid.value,
          navType: navTypeRaw as NavigationTypeCode,
        });
        break;
      }
      case RtrpRecordType.ViewportEvent: {
        if (payload.byteLength < 10) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated ViewportEvent (requires fixed 10 bytes)');
        }
        const orientationRaw = payload[4] ?? 0;
        if (orientationRaw > 3) {
          throw new RtrpError('INVALID_ORIENTATION', `Invalid ViewportEvent orientation: ${orientationRaw}`);
        }
        const kbVisibleRaw = payload[5] ?? 0;
        if (kbVisibleRaw > 1) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid ViewportEvent kb_visible: ${kbVisibleRaw}`);
        }
        pPos = 10;
        records.push({
          type: 0x06,
          kind: 'ViewportEvent',
          deltaTsMs: deltaRes.value,
          wDp: pView.getUint16(0, true),
          hDp: pView.getUint16(2, true),
          orientation: orientationRaw as RtrpOrientationCode,
          kbVisible: kbVisibleRaw === 1,
          kbHDp: pView.getUint16(6, true),
          safeTop: payload[8] ?? 0,
          safeBottom: payload[9] ?? 0,
        });
        break;
      }
      case RtrpRecordType.MaskRegion: {
        const winId = decodeUvarint(payload, pPos);
        pPos = winId.nextOffset;
        const count = decodeUvarint(payload, pPos);
        pPos = count.nextOffset;
        if (count.value > RTRP_MAX_MASK_REGIONS_PER_RECORD) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `MaskRegion count ${count.value} exceeds cap ${RTRP_MAX_MASK_REGIONS_PER_RECORD}`,
          );
        }
        const boxes: MaskBox[] = [];
        for (let i = 0; i < count.value; i++) {
          const x = decodeSvarint(payload, pPos);
          pPos = x.nextOffset;
          const y = decodeSvarint(payload, pPos);
          pPos = y.nextOffset;
          const w = decodeUvarint(payload, pPos);
          pPos = w.nextOffset;
          const h = decodeUvarint(payload, pPos);
          pPos = h.nextOffset;
          if (pPos >= payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated MaskRegion box reason');
          }
          const reason = payload[pPos] ?? 0;
          pPos += 1;
          boxes.push({ x: x.value, y: y.value, w: w.value, h: h.value, reason });
        }
        records.push({
          type: 0x07,
          kind: 'MaskRegion',
          deltaTsMs: deltaRes.value,
          winId: winId.value,
          boxes,
        });
        break;
      }
      case RtrpRecordType.DirtyTileFrame: {
        const winId = decodeUvarint(payload, pPos);
        pPos = winId.nextOffset;
        if (pPos + 3 > payload.byteLength) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated DirtyTileFrame header');
        }
        const fmtRaw = payload[pPos] ?? 0;
        if (fmtRaw !== DirtyTileFormat.Webp && fmtRaw !== DirtyTileFormat.Png) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid DirtyTileFrame fmt: ${fmtRaw}`);
        }
        const scaleX100 = pView.getUint16(pPos + 1, true);
        pPos += 3;
        const tileCount = decodeUvarint(payload, pPos);
        pPos = tileCount.nextOffset;
        if (tileCount.value > RTRP_MAX_TILES_PER_FRAME) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `DirtyTileFrame tile_count ${tileCount.value} exceeds cap ${RTRP_MAX_TILES_PER_FRAME}`,
          );
        }
        const tiles: DirtyTile[] = [];
        for (let i = 0; i < tileCount.value; i++) {
          if (pPos + 8 > payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated DirtyTile bounds');
          }
          const x = pView.getUint16(pPos, true);
          const y = pView.getUint16(pPos + 2, true);
          const w = pView.getUint16(pPos + 4, true);
          const h = pView.getUint16(pPos + 6, true);
          pPos += 8;
          const dataLen = decodeUvarint(payload, pPos);
          pPos = dataLen.nextOffset;
          if (pPos + dataLen.value > payload.byteLength) {
            throw new RtrpError('TRUNCATED_RECORD', 'Truncated DirtyTile data');
          }
          const data = Uint8Array.from(payload.subarray(pPos, pPos + dataLen.value));
          pPos += dataLen.value;
          tiles.push({ x, y, w, h, data });
        }
        records.push({
          type: 0x08,
          kind: 'DirtyTileFrame',
          deltaTsMs: deltaRes.value,
          winId: winId.value,
          fmt: fmtRaw as DirtyTileFormatCode,
          scaleX100,
          tiles,
        });
        break;
      }
      case RtrpRecordType.LifecycleEvent: {
        if (payload.byteLength < 1) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated LifecycleEvent');
        }
        const stateRaw = payload[0] ?? 0;
        if (stateRaw > 7) {
          throw new RtrpError('INVALID_ENUM_VALUE', `Invalid LifecycleEvent state: ${stateRaw}`);
        }
        pPos = 1;
        const droppedCount = decodeUvarint(payload, pPos);
        pPos = droppedCount.nextOffset;
        records.push({
          type: 0x09,
          kind: 'LifecycleEvent',
          deltaTsMs: deltaRes.value,
          state: stateRaw as LifecycleStateCode,
          droppedCount: droppedCount.value,
        });
        break;
      }
      case RtrpRecordType.CustomMarker: {
        if (payload.byteLength < 16) {
          throw new RtrpError('TRUNCATED_RECORD', 'Truncated CustomMarker event_uuid');
        }
        const eventUuid = bytesToUuid(payload.subarray(0, 16));
        pPos = 16;
        const eventNameSid = decodeUvarint(payload, pPos);
        pPos = eventNameSid.nextOffset;
        records.push({
          type: 0x0a,
          kind: 'CustomMarker',
          deltaTsMs: deltaRes.value,
          eventUuid,
          eventNameSid: eventNameSid.value,
        });
        break;
      }
      case RtrpRecordType.StringTableAppend: {
        const countRes = decodeUvarint(payload, pPos);
        pPos = countRes.nextOffset;
        if (countRes.value > RTRP_MAX_STRINGS_PER_APPEND) {
          throw new RtrpError(
            'COLLECTION_LIMIT_EXCEEDED',
            `StringTableAppend count ${countRes.value} exceeds cap ${RTRP_MAX_STRINGS_PER_APPEND}`,
          );
        }
        const added: string[] = [];
        for (let i = 0; i < countRes.value; i++) {
          const sRes = readUtf8WithUvarintLen(payload, pPos, RTRP_MAX_STRING_BYTE_LEN);
          pPos = sRes.nextOffset;
          added.push(sRes.text);
          stringTable.push(sRes.text);
        }
        records.push({
          type: 0x0f,
          kind: 'StringTableAppend',
          deltaTsMs: deltaRes.value,
          strings: added,
        });
        break;
      }
      default: {
        isKnown = false;
        // Forward compatibility: unknown record types MUST be skipped by payload_len
        records.push({
          type: recType,
          kind: 'Unknown',
          deltaTsMs: deltaRes.value,
          rawPayload: Uint8Array.from(payload),
        });
        break;
      }
    }

    if (isKnown && pPos !== payload.byteLength) {
      throw new RtrpError(
        'TRAILING_RECORD_BYTES',
        `Known record #${recordIndex} (type 0x${recType.toString(16)}) left ${payload.byteLength - pPos} unconsumed trailing byte(s)`,
      );
    }

    recordIndex += 1;
  }

  return { records, stringTable, privacyViolations };
}

export function encodeWebRrwebPayload(events: readonly RrwebEvent[]): Uint8Array {
  if (events.length === 0) {
    return new Uint8Array(0);
  }
  const ndjson = `${events.map((ev) => JSON.stringify(ev)).join('\n')}\n`;
  return utf8Encoder.encode(ndjson);
}

export function decodeWebRrwebPayload(bytes: Uint8Array): RrwebEvent[] {
  if (bytes.byteLength === 0) {
    return [];
  }
  let text: string;
  try {
    text = utf8DecoderStrict.decode(bytes);
  } catch {
    throw new RtrpError('INVALID_UTF8', 'Web rrweb NDJSON payload is not valid UTF-8');
  }
  const withoutTrailingNewline = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (withoutTrailingNewline === '') {
    return [];
  }
  const lines = withoutTrailingNewline.split('\n');
  const events: RrwebEvent[] = [];
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new RtrpError('INVALID_NDJSON', `Invalid JSON on NDJSON line ${i + 1}`);
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>)['type'] !== 'number' ||
      typeof (parsed as Record<string, unknown>)['timestamp'] !== 'number'
    ) {
      throw new RtrpError(
        'INVALID_NDJSON',
        `NDJSON line ${i + 1} missing numeric rrweb event "type" or "timestamp"`,
      );
    }
    events.push(parsed as RrwebEvent);
  }
  return events;
}

function compressPayload(raw: Uint8Array, compression: RtrpCompressionCode): Uint8Array {
  switch (compression) {
    case RtrpCompression.None:
      return Uint8Array.from(raw);
    case RtrpCompression.Zstd:
      return new Uint8Array(zlib.zstdCompressSync(raw));
    case RtrpCompression.DeflateRaw:
      return new Uint8Array(zlib.deflateRawSync(raw));
    case RtrpCompression.Gzip:
      return new Uint8Array(zlib.gzipSync(raw));
  }
}

const ZSTD_MAX_WINDOW_LOG = 22; // 4 MiB sliding-window cap per docs/protocol.md § 4.2-4.3

function isMaxOutputLengthError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === 'ERR_BUFFER_TOO_LARGE' ||
    /Cannot create a Buffer larger than|maxOutputLength/i.test(err.message)
  );
}

function isZstdWindowLogError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === 'ZSTD_error_frameParameter_windowTooLarge' ||
    /Frame requires too much memory for decoding/i.test(err.message)
  );
}

interface ZlibInfoResult {
  readonly buffer: Buffer;
  readonly engine: { readonly bytesWritten: number };
}

function isZlibInfoResult(val: unknown): val is ZlibInfoResult {
  if (val === null || typeof val !== 'object') {
    return false;
  }
  const obj = val as Record<string, unknown>;
  if (!Buffer.isBuffer(obj['buffer'])) {
    return false;
  }
  const engine = obj['engine'];
  if (engine === null || typeof engine !== 'object') {
    return false;
  }
  return typeof (engine as Record<string, unknown>)['bytesWritten'] === 'number';
}

function concatUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 0) {
    return new Uint8Array(0);
  }
  if (parts.length === 1) {
    return parts[0] ?? new Uint8Array(0);
  }
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function decompressZstdStreamBounded(
  compressed: Uint8Array,
  maxTotalOutputBytes: number,
  verifyFzstd: boolean,
  allowTrailingNonZstd = false,
): {
  readonly combined: Uint8Array;
  readonly segments: readonly Uint8Array[];
  readonly fzstdVerified: boolean;
  readonly bytesConsumed: number;
} {
  if (compressed.byteLength === 0) {
    throw new RtrpError('DECOMPRESSION_FAILED', 'Empty Zstd payload');
  }

  const segments: Uint8Array[] = [];
  let pos = 0;
  let totalOut = 0;
  let allFzstdMatch = true;

  while (pos < compressed.byteLength) {
    if (
      allowTrailingNonZstd &&
      segments.length > 0 &&
      !startsWithBytes(compressed, ZSTD_MAGIC_BYTES, pos)
    ) {
      break;
    }

    const remainingBudget = maxTotalOutputBytes - totalOut;
    // Node zlib requires maxOutputLength >= 1; if remainingBudget === 0 we allow 1 byte
    // strictly to detect whether a subsequent Zstd frame produces non-empty output (> 0).
    const zlibLimit = Math.max(1, remainingBudget);
    const slice = compressed.subarray(pos);

    let rawResult: unknown;
    try {
      rawResult = zlib.zstdDecompressSync(slice, {
        maxOutputLength: zlibLimit,
        info: true,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: ZSTD_MAX_WINDOW_LOG },
      });
    } catch (err) {
      if (isMaxOutputLengthError(err) || isZstdWindowLogError(err)) {
        throw new RtrpError(
          'ZIP_BOMB_DETECTED',
          `Zstd stream exceeded hard ceiling of ${maxTotalOutputBytes} bytes (or windowLogMax=${ZSTD_MAX_WINDOW_LOG})`,
        );
      }
      if (allowTrailingNonZstd && segments.length > 0) {
        break;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new RtrpError('DECOMPRESSION_FAILED', `Failed decompressing Zstd frame at offset ${pos}: ${msg}`);
    }

    if (!isZlibInfoResult(rawResult)) {
      throw new RtrpError('DECOMPRESSION_FAILED', 'Unexpected Node zlib zstd info result shape');
    }

    const bytesConsumed = rawResult.engine.bytesWritten;
    if (bytesConsumed <= 0 || pos + bytesConsumed > compressed.byteLength) {
      throw new RtrpError(
        'DECOMPRESSION_FAILED',
        `Invalid Zstd frame consumption (${bytesConsumed} bytes) at offset ${pos}`,
      );
    }

    const outU8 = new Uint8Array(
      rawResult.buffer.buffer,
      rawResult.buffer.byteOffset,
      rawResult.buffer.byteLength,
    );

    if (outU8.byteLength > remainingBudget) {
      throw new RtrpError(
        'ZIP_BOMB_DETECTED',
        `Zstd stream cumulative output ${totalOut + outU8.byteLength} exceeded hard ceiling of ${maxTotalOutputBytes} bytes`,
      );
    }

    if (verifyFzstd) {
      // Strictly cross-check ONLY the single already-bounded frame slice — NEVER an unchecked multi-frame buffer!
      const frameSlice = compressed.subarray(pos, pos + bytesConsumed);
      try {
        const fzOut = fzstd.decompress(frameSlice);
        if (fzOut.byteLength !== outU8.byteLength || Buffer.compare(fzOut, outU8) !== 0) {
          allFzstdMatch = false;
        }
      } catch {
        allFzstdMatch = false;
      }
    }

    segments.push(outU8);
    totalOut += outU8.byteLength;
    pos += bytesConsumed;
  }

  return {
    combined: concatUint8Arrays(segments),
    segments,
    fzstdVerified: verifyFzstd && segments.length > 0 && allFzstdMatch,
    bytesConsumed: pos,
  };
}

function parseGzipHeaderEnd(buf: Uint8Array, startOffset: number): number {
  if (startOffset + 10 > buf.byteLength) {
    return -1;
  }
  if (
    buf[startOffset] !== 0x1f ||
    buf[startOffset + 1] !== 0x8b ||
    buf[startOffset + 2] !== 0x08
  ) {
    return -1;
  }
  const flg = buf[startOffset + 3] ?? 0;
  if ((flg & 0xe0) !== 0) {
    return -1;
  }
  let pos = startOffset + 10;
  if ((flg & 0x04) !== 0) {
    if (pos + 2 > buf.byteLength) return -1;
    const xlen = (buf[pos] ?? 0) | ((buf[pos + 1] ?? 0) << 8);
    pos += 2 + xlen;
    if (pos > buf.byteLength) return -1;
  }
  if ((flg & 0x08) !== 0) {
    while (pos < buf.byteLength && buf[pos] !== 0) {
      pos += 1;
    }
    if (pos >= buf.byteLength) return -1;
    pos += 1;
  }
  if ((flg & 0x10) !== 0) {
    while (pos < buf.byteLength && buf[pos] !== 0) {
      pos += 1;
    }
    if (pos >= buf.byteLength) return -1;
    pos += 1;
  }
  if ((flg & 0x02) !== 0) {
    if (pos + 2 > buf.byteLength) return -1;
    pos += 2;
  }
  return pos;
}

function decompressEmbeddedGzipBounded(
  compressed: Uint8Array,
  maxTotalOutputBytes: number,
): {
  readonly combined: Uint8Array;
  readonly segments: readonly Uint8Array[];
  readonly bytesConsumed: number;
} {
  if (compressed.byteLength === 0) {
    throw new RtrpError('DECOMPRESSION_FAILED', 'Empty Gzip payload');
  }
  const segments: Uint8Array[] = [];
  let pos = 0;
  let totalOut = 0;

  while (pos < compressed.byteLength) {
    if (segments.length > 0 && !startsWithBytes(compressed, GZIP_MAGIC_BYTES, pos)) {
      break;
    }
    const deflateStart = parseGzipHeaderEnd(compressed, pos);
    if (deflateStart === -1) {
      if (segments.length > 0) {
        break;
      }
      throw new RtrpError('DECOMPRESSION_FAILED', `Invalid RFC 1952 Gzip header at offset ${pos}`);
    }

    const remainingBudget = maxTotalOutputBytes - totalOut;
    const zlibLimit = Math.max(1, remainingBudget);
    let rawResult: unknown;
    try {
      rawResult = zlib.inflateRawSync(compressed.subarray(deflateStart), {
        maxOutputLength: zlibLimit,
        info: true,
      });
    } catch (err) {
      if (isMaxOutputLengthError(err)) {
        throw new RtrpError(
          'ZIP_BOMB_DETECTED',
          `Gzip stream exceeded hard ceiling of ${maxTotalOutputBytes} bytes`,
        );
      }
      if (segments.length > 0) {
        break;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new RtrpError('DECOMPRESSION_FAILED', `Failed inflating embedded Gzip member at offset ${pos}: ${msg}`);
    }

    if (!isZlibInfoResult(rawResult)) {
      throw new RtrpError('DECOMPRESSION_FAILED', 'Unexpected Node zlib inflateRaw info result shape');
    }

    const deflateBytesConsumed = rawResult.engine.bytesWritten;
    const outU8 = new Uint8Array(
      rawResult.buffer.buffer,
      rawResult.buffer.byteOffset,
      rawResult.buffer.byteLength,
    );

    if (outU8.byteLength > remainingBudget) {
      throw new RtrpError(
        'ZIP_BOMB_DETECTED',
        `Gzip stream cumulative output ${totalOut + outU8.byteLength} exceeded hard ceiling of ${maxTotalOutputBytes} bytes`,
      );
    }

    segments.push(outU8);
    totalOut += outU8.byteLength;

    const afterTrailer = deflateStart + deflateBytesConsumed + 8;
    if (deflateBytesConsumed <= 0 || afterTrailer > compressed.byteLength) {
      pos = Math.min(compressed.byteLength, deflateStart + Math.max(1, deflateBytesConsumed));
      break;
    }
    pos = afterTrailer;
  }

  return {
    combined: concatUint8Arrays(segments),
    segments,
    bytesConsumed: pos,
  };
}

function decompressPayloadBounded(
  compressed: Uint8Array,
  compression: RtrpCompressionCode,
  maxOutputLength: number,
  verifyFzstd: boolean,
): { readonly raw: Uint8Array; readonly fzstdVerified: boolean } {
  if (compression === RtrpCompression.None) {
    if (compressed.byteLength > maxOutputLength) {
      throw new RtrpError(
        'ZIP_BOMB_DETECTED',
        `Uncompressed payload ${compressed.byteLength} exceeds max cap ${maxOutputLength}`,
      );
    }
    return { raw: Uint8Array.from(compressed), fzstdVerified: false };
  }

  if (compression === RtrpCompression.Zstd) {
    const res = decompressZstdStreamBounded(compressed, maxOutputLength, verifyFzstd);
    if (verifyFzstd && !res.fzstdVerified && res.segments.length > 0) {
      throw new RtrpError(
        'DECOMPRESSION_FAILED',
        'fzstd browser-compatible Zstd output differed from Node zlib Zstd output',
      );
    }
    return { raw: res.combined, fzstdVerified: res.fzstdVerified };
  }

  try {
    const zlibLimit = Math.max(1, maxOutputLength);
    const decompressed =
      compression === RtrpCompression.DeflateRaw
        ? zlib.inflateRawSync(compressed, { maxOutputLength: zlibLimit })
        : zlib.gunzipSync(compressed, { maxOutputLength: zlibLimit });

    const raw = new Uint8Array(
      decompressed.buffer,
      decompressed.byteOffset,
      decompressed.byteLength,
    );

    if (raw.byteLength > maxOutputLength) {
      throw new RtrpError(
        'ZIP_BOMB_DETECTED',
        `Decompressed stream (${raw.byteLength} bytes) exceeded hard ceiling of ${maxOutputLength} bytes`,
      );
    }

    return { raw, fzstdVerified: false };
  } catch (err) {
    if (err instanceof RtrpError) {
      throw err;
    }
    if (isMaxOutputLengthError(err)) {
      throw new RtrpError(
        'ZIP_BOMB_DETECTED',
        `Decompressed stream exceeded hard ceiling of ${maxOutputLength} bytes`,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new RtrpError('DECOMPRESSION_FAILED', `Failed decompressing payload: ${msg}`);
  }
}

export function encodeRtrpFrame(input: RtrpEncodeInput): Uint8Array {
  if (input.endTsMs < input.baseTsMs) {
    throw new RtrpError(
      'INVALID_TIME_RANGE',
      `end_ts_ms (${input.endTsMs}) must be >= base_ts_ms (${input.baseTsMs})`,
    );
  }

  const sdkVerStr = input.sdkVer ?? '0.1.0';
  const sdkVerBytes = utf8Encoder.encode(sdkVerStr);
  if (sdkVerBytes.byteLength > RTRP_MAX_SDK_VER_LEN) {
    throw new RtrpError(
      'SDK_VER_TOO_LONG',
      `sdk_ver length ${sdkVerBytes.byteLength} exceeds max ${RTRP_MAX_SDK_VER_LEN}`,
    );
  }

  let rawPayload: Uint8Array;
  if (input.rawPayload !== undefined) {
    rawPayload = input.rawPayload;
  } else if (input.captureMode === RtrpCaptureMode.WebRrwebNdjson) {
    rawPayload = encodeWebRrwebPayload(input.rrwebEvents ?? []);
  } else {
    rawPayload = encodeMobileRecords(input.mobileRecords ?? [], {
      allowForbiddenMaskedText: input.allowForbiddenMaskedText,
    });
  }

  if (rawPayload.byteLength > RTRP_MAX_UNCOMPRESSED_LEN) {
    throw new RtrpError(
      'UNCOMPRESSED_LEN_EXCEEDS_CAP',
      `Uncompressed payload ${rawPayload.byteLength} exceeds ${RTRP_MAX_UNCOMPRESSED_LEN}`,
    );
  }

  const compressed = compressPayload(rawPayload, input.compression);
  if (compressed.byteLength > RTRP_MAX_COMPRESSED_LEN) {
    throw new RtrpError(
      'COMPRESSED_LEN_EXCEEDS_CAP',
      `Compressed payload ${compressed.byteLength} exceeds ${RTRP_MAX_COMPRESSED_LEN}`,
    );
  }

  const headerExtension = input.headerExtension ?? new Uint8Array(0);
  const headerLen = RTRP_MIN_HEADER_BODY_LEN + sdkVerBytes.byteLength + headerExtension.byteLength;
  if (headerLen > 0xffff) {
    throw new RtrpError(
      'HEADER_TOO_LARGE',
      `header_len ${headerLen} exceeds u16 maximum (65535)`,
    );
  }
  const hasCrc32 = input.hasCrc32 ?? true;
  const flagsByte =
    (input.compression & 0x03) |
    ((input.captureMode & 0x03) << 2) |
    (hasCrc32 ? 0x10 : 0) |
    (input.isFinal ? 0x20 : 0) |
    (input.hasFullSnapshot ? 0x40 : 0);

  const sessionBytes = uuidToBytes(input.sessionId);
  const windowBytes = uuidToBytes(input.windowId ?? ZERO_UUID);
  const totalLen =
    RTRP_PREFIX_AND_LEN_BYTES + headerLen + compressed.byteLength + (hasCrc32 ? 4 : 0);

  const frame = new Uint8Array(totalLen);
  const view = makeDataView(frame);

  frame.set(RTRP_MAGIC_BYTES, 0);
  frame[4] = RTRP_VERSION_1;
  frame[5] = flagsByte;
  view.setUint16(6, headerLen, true);

  frame.set(sessionBytes, 8);
  frame.set(windowBytes, 24);
  view.setUint32(40, input.chunkSeq >>> 0, true);
  view.setBigUint64(44, BigInt(Math.trunc(input.baseTsMs)), true);
  view.setBigUint64(52, BigInt(Math.trunc(input.endTsMs)), true);
  frame[60] = input.platform & 0xff;
  view.setUint16(61, input.viewportW, true);
  view.setUint16(63, input.viewportH, true);
  view.setUint16(65, input.densityX100 ?? 100, true);
  frame[67] = (input.orientation ?? RtrpOrientation.Portrait) & 0xff;
  frame[68] = sdkVerBytes.byteLength;
  frame.set(sdkVerBytes, 69);

  const lenOffset = 69 + sdkVerBytes.byteLength;
  view.setUint32(lenOffset, rawPayload.byteLength >>> 0, true);
  view.setUint32(lenOffset + 4, compressed.byteLength >>> 0, true);

  if (headerExtension.byteLength > 0) {
    frame.set(headerExtension, lenOffset + 8);
  }

  const payloadOffset = RTRP_PREFIX_AND_LEN_BYTES + headerLen;
  frame.set(compressed, payloadOffset);

  if (hasCrc32) {
    const crcEnd = payloadOffset + compressed.byteLength;
    const crc = computeCrc32(frame.subarray(0, crcEnd));
    view.setUint32(crcEnd, crc, true);
  }

  return frame;
}

export function inspectRtrpHeader(
  bytes: Uint8Array,
  opts: {
    readonly strictFlags?: boolean;
    readonly maxUncompressedLen?: number;
    readonly maxCompressedLen?: number;
  } = {},
): RtrpHeaderInspection {
  const strictFlags = opts.strictFlags ?? true;
  const maxUncompressed = opts.maxUncompressedLen ?? RTRP_MAX_UNCOMPRESSED_LEN;
  const maxCompressed = opts.maxCompressedLen ?? RTRP_MAX_COMPRESSED_LEN;

  if (bytes.byteLength < RTRP_PREFIX_AND_LEN_BYTES) {
    throw new RtrpError(
      'TRUNCATED_PREFIX',
      `Frame length ${bytes.byteLength} is smaller than 8-byte prefix+header_len`,
    );
  }

  if (
    bytes[0] !== RTRP_MAGIC_BYTES[0] ||
    bytes[1] !== RTRP_MAGIC_BYTES[1] ||
    bytes[2] !== RTRP_MAGIC_BYTES[2] ||
    bytes[3] !== RTRP_MAGIC_BYTES[3]
  ) {
    throw new RtrpError('INVALID_MAGIC', 'Frame does not begin with ASCII magic "RTRP"');
  }

  const version = bytes[4] ?? 0;
  if (version !== RTRP_VERSION_1) {
    throw new RtrpError('UNSUPPORTED_VERSION', `Unsupported RTRP version: ${version}`);
  }

  const flagsByte = bytes[5] ?? 0;
  const compression = (flagsByte & 0x03) as RtrpCompressionCode;
  const captureModeRaw = (flagsByte >>> 2) & 0x03;
  if (captureModeRaw > 2) {
    throw new RtrpError('INVALID_CAPTURE_MODE', `Invalid capture_mode bits: ${captureModeRaw}`);
  }
  const hasCrc32 = (flagsByte & 0x10) !== 0;
  const isFinal = (flagsByte & 0x20) !== 0;
  const hasFullSnapshot = (flagsByte & 0x40) !== 0;
  const reservedBit = (flagsByte & 0x80) !== 0;

  if (strictFlags && reservedBit) {
    throw new RtrpError('RESERVED_FLAG_SET', 'Reserved flag bit 7 (0x80) must be 0 in RTRP v1');
  }

  const view = makeDataView(bytes);
  const headerLen = view.getUint16(6, true);
  if (headerLen < RTRP_MIN_HEADER_BODY_LEN) {
    throw new RtrpError(
      'HEADER_TOO_SHORT',
      `header_len=${headerLen} is below minimum ${RTRP_MIN_HEADER_BODY_LEN}`,
    );
  }

  const payloadOffset = RTRP_PREFIX_AND_LEN_BYTES + headerLen;
  if (bytes.byteLength < payloadOffset) {
    throw new RtrpError(
      'TRUNCATED_HEADER',
      `Buffer length ${bytes.byteLength} truncated before end of header (${payloadOffset})`,
    );
  }

  const sessionId = bytesToUuid(bytes.subarray(8, 24));
  const windowId = bytesToUuid(bytes.subarray(24, 40));
  const chunkSeq = view.getUint32(40, true);
  const baseTsBig = view.getBigUint64(44, true);
  const endTsBig = view.getBigUint64(52, true);
  if (endTsBig < baseTsBig) {
    throw new RtrpError(
      'INVALID_TIME_RANGE',
      `Header end_ts_ms (${endTsBig.toString()}) is less than base_ts_ms (${baseTsBig.toString()})`,
    );
  }
  const baseTsMs = Number(baseTsBig);
  const endTsMs = Number(endTsBig);
  const platformRaw = bytes[60] ?? 0;
  if (platformRaw < 1 || platformRaw > 5) {
    throw new RtrpError('INVALID_PLATFORM', `Invalid platform code: ${platformRaw}`);
  }

  const viewportW = view.getUint16(61, true);
  const viewportH = view.getUint16(63, true);
  const densityX100 = view.getUint16(65, true);
  const orientationRaw = bytes[67] ?? 0;
  if (orientationRaw > 3) {
    throw new RtrpError('INVALID_ORIENTATION', `Invalid orientation code: ${orientationRaw}`);
  }

  const sdkVerLen = bytes[68] ?? 0;
  if (sdkVerLen > RTRP_MAX_SDK_VER_LEN) {
    throw new RtrpError(
      'SDK_VER_TOO_LONG',
      `sdk_ver_len=${sdkVerLen} exceeds max ${RTRP_MAX_SDK_VER_LEN}`,
    );
  }
  const minRequiredHeaderLen = RTRP_MIN_HEADER_BODY_LEN + sdkVerLen;
  if (headerLen < minRequiredHeaderLen) {
    throw new RtrpError(
      'HEADER_TOO_SHORT',
      `header_len=${headerLen} too small for sdk_ver_len=${sdkVerLen} (need >= ${minRequiredHeaderLen})`,
    );
  }

  let sdkVer: string;
  try {
    sdkVer = utf8DecoderStrict.decode(bytes.subarray(69, 69 + sdkVerLen));
  } catch {
    throw new RtrpError('INVALID_UTF8', 'sdk_ver header field is not valid UTF-8');
  }

  const lenOffset = 69 + sdkVerLen;
  const uncompressedLen = view.getUint32(lenOffset, true);
  const compressedLen = view.getUint32(lenOffset + 4, true);

  if (uncompressedLen > maxUncompressed) {
    throw new RtrpError(
      'UNCOMPRESSED_LEN_EXCEEDS_CAP',
      `Header uncompressed_len=${uncompressedLen} exceeds cap ${maxUncompressed}`,
    );
  }
  if (compressedLen > maxCompressed) {
    throw new RtrpError(
      'COMPRESSED_LEN_EXCEEDS_CAP',
      `Header compressed_len=${compressedLen} exceeds cap ${maxCompressed}`,
    );
  }
  if (compression === RtrpCompression.None && compressedLen !== uncompressedLen) {
    throw new RtrpError(
      'LENGTH_MISMATCH',
      `compression=none requires compressed_len (${compressedLen}) === uncompressed_len (${uncompressedLen})`,
    );
  }

  const headerExtension = Uint8Array.from(bytes.subarray(lenOffset + 8, payloadOffset));
  const payloadEndOffset = payloadOffset + compressedLen;
  const expectedFrameLength = payloadEndOffset + (hasCrc32 ? 4 : 0);

  let crc32Stored: number | undefined;
  let crc32Computed: number | undefined;
  let crc32Valid: boolean | undefined;

  if (hasCrc32 && bytes.byteLength >= expectedFrameLength) {
    crc32Stored = view.getUint32(payloadEndOffset, true);
    crc32Computed = computeCrc32(bytes.subarray(0, payloadEndOffset));
    crc32Valid = crc32Stored === crc32Computed;
  }

  return {
    header: {
      version,
      flags: {
        compression,
        captureMode: captureModeRaw as RtrpCaptureModeCode,
        hasCrc32,
        isFinal,
        hasFullSnapshot,
        reservedBit,
      },
      flagsByte,
      headerLen,
      sessionId,
      windowId,
      chunkSeq,
      baseTsMs,
      endTsMs,
      platform: platformRaw as RtrpPlatformCode,
      viewportW,
      viewportH,
      densityX100,
      orientation: orientationRaw as RtrpOrientationCode,
      sdkVer,
      uncompressedLen,
      compressedLen,
      headerExtension,
    },
    payloadOffset,
    payloadEndOffset,
    expectedFrameLength,
    crc32Stored,
    crc32Computed,
    crc32Valid,
  };
}

export function decodeRtrpFrame(
  bytes: Uint8Array,
  opts: RtrpDecodeOptions = {},
): DecodedRtrpFrame {
  const inspection = inspectRtrpHeader(bytes, opts);
  const { header, payloadOffset, payloadEndOffset, expectedFrameLength } = inspection;

  if (bytes.byteLength < expectedFrameLength) {
    throw new RtrpError(
      'TRUNCATED_FRAME',
      `Frame truncated: expected ${expectedFrameLength} bytes, got ${bytes.byteLength}`,
    );
  }
  if (!opts.allowTrailingBytes && bytes.byteLength > expectedFrameLength) {
    throw new RtrpError(
      'TRAILING_BYTES',
      `Unexpected ${bytes.byteLength - expectedFrameLength} trailing bytes after frame`,
    );
  }

  if (header.flags.hasCrc32 && inspection.crc32Valid === false) {
    throw new RtrpError(
      'CRC32_MISMATCH',
      `CRC-32 mismatch: stored=0x${(inspection.crc32Stored ?? 0).toString(16)}, computed=0x${(inspection.crc32Computed ?? 0).toString(16)}`,
    );
  }

  const compressedPayload = Uint8Array.from(bytes.subarray(payloadOffset, payloadEndOffset));
  const maxUncompressed = opts.maxUncompressedLen ?? RTRP_MAX_UNCOMPRESSED_LEN;
  // Tight streaming bound per docs/protocol.md § 4.3: never expand beyond min(header.uncompressed_len, MAX_UNCOMPRESSED_LEN)
  const effectiveCap = Math.min(header.uncompressedLen, maxUncompressed);
  const { raw: rawPayload, fzstdVerified } = decompressPayloadBounded(
    compressedPayload,
    header.flags.compression,
    effectiveCap,
    opts.verifyFzstd ?? true,
  );

  if (rawPayload.byteLength !== header.uncompressedLen) {
    throw new RtrpError(
      'UNCOMPRESSED_LEN_MISMATCH',
      `Header declared uncompressed_len=${header.uncompressedLen}, but decompressed ${rawPayload.byteLength} bytes`,
    );
  }

  if (header.flags.captureMode === RtrpCaptureMode.WebRrwebNdjson) {
    const rrwebEvents = decodeWebRrwebPayload(rawPayload);
    return {
      header,
      compressedPayload,
      rawPayload,
      crc32: inspection.crc32Stored,
      frameByteLength: expectedFrameLength,
      fzstdVerified,
      rrwebEvents,
      privacyViolations: [],
    };
  }

  const decodedMobile = decodeMobileRecords(rawPayload, {
    strictPrivacyInvariant: opts.strictPrivacyInvariant,
  });

  return {
    header,
    compressedPayload,
    rawPayload,
    crc32: inspection.crc32Stored,
    frameByteLength: expectedFrameLength,
    fzstdVerified,
    mobileRecords: decodedMobile.records,
    stringTable: decodedMobile.stringTable,
    privacyViolations: decodedMobile.privacyViolations,
  };
}

export function decodeRtrpStream(
  bytes: Uint8Array,
  opts: RtrpDecodeOptions = {},
): RtrpStreamResult {
  const frames: RtrpStreamFrameEntry[] = [];
  let offset = 0;

  while (offset < bytes.byteLength) {
    const slice = bytes.subarray(offset);
    const frame = decodeRtrpFrame(slice, { ...opts, allowTrailingBytes: true });
    frames.push({
      frame,
      byteOffset: offset,
      byteLength: frame.frameByteLength,
    });
    offset += frame.frameByteLength;
  }

  return {
    frames,
    totalBytesConsumed: offset,
  };
}

// =============================================================================
// Golden Frame Builders (100% docs/protocol.md § 4.5 Wire-Exact)
// =============================================================================

export interface GoldenMobileOverrides {
  readonly sessionId?: string;
  readonly windowId?: string;
  readonly chunkSeq?: number;
  readonly baseTsMs?: number;
  readonly endTsMs?: number;
  readonly platform?: RtrpPlatformCode;
  readonly compression?: RtrpCompressionCode;
  readonly isFinal?: boolean;
  readonly hasFullSnapshot?: boolean;
  readonly sdkVer?: string;
  readonly extraRecords?: readonly RtrpMobileRecord[];
}

export function buildGoldenMobileWireframeFrame(
  overrides: GoldenMobileOverrides = {},
): {
  readonly bytes: Uint8Array;
  readonly sessionId: string;
  readonly windowId: string;
  readonly header: RtrpHeader;
  readonly records: readonly RtrpMobileRecord[];
} {
  const baseTsMs = overrides.baseTsMs ?? 1_766_289_600_000;
  const endTsMs = overrides.endTsMs ?? baseTsMs + 4_500;
  const sessionId = overrides.sessionId ?? generateUuidV7(baseTsMs);
  const windowId = overrides.windowId ?? generateUuidV7(baseTsMs);
  const markerUuid = generateUuidV7(baseTsMs + 3_500);

  // 1-based StringTableAppend: sid=0 is "", sid=1="Android 14", sid=2="Unisoc T606",
  // sid=3="1.4.2", sid=4="Sign In", sid=5="Continue", sid=6="btn_submit",
  // sid=7="/home", sid=8="/checkout", sid=9="checkout_clicked"
  const records: RtrpMobileRecord[] = [
    {
      type: 0x0f,
      kind: 'StringTableAppend',
      deltaTsMs: 0,
      strings: [
        'Android 14',
        'Unisoc T606',
        '1.4.2',
        'Sign In',
        'Continue',
        'btn_submit',
        '/home',
        '/checkout',
        'checkout_clicked',
      ],
    },
    {
      type: 0x00,
      kind: 'SessionMeta',
      deltaTsMs: 0,
      osVerSid: 1,
      deviceModelSid: 2,
      appVerSid: 3,
      totalRamMb: 2048,
      deviceFlags: 1, // low_ram
      maskPolicy: 9, // mask_all_text_inputs | pii_scrubber
      clockSkewHintMs: -250,
    },
    {
      type: 0x01,
      kind: 'Keyframe',
      deltaTsMs: 10,
      windows: [
        {
          winId: 1,
          winFlags: WindowFlag.IsFocused,
          x: 0,
          y: 0,
          w: 390,
          h: 844,
          dimAlpha: 0,
          nodes: [
            {
              nodeId: 1,
              parentId: 0,
              kind: WireframeNodeKind.Container,
              flags: WireframeNodeFlag.Visible | WireframeNodeFlag.HasBg,
              x: 0,
              y: 0,
              w: 390,
              h: 844,
              bgRgba: 0xffffffff,
            },
            {
              nodeId: 2,
              parentId: 1,
              kind: WireframeNodeKind.Text,
              flags: WireframeNodeFlag.Visible | WireframeNodeFlag.HasText | WireframeNodeFlag.HasFg,
              x: 24,
              y: 80,
              w: 200,
              h: 32,
              fgRgba: 0x111827ff,
              textSid: 4, // "Sign In"
              fontSp: 22,
              textStyle: 1,
            },
            {
              nodeId: 3,
              parentId: 1,
              kind: WireframeNodeKind.Input,
              flags:
                WireframeNodeFlag.Visible |
                WireframeNodeFlag.Masked |
                WireframeNodeFlag.Focused |
                WireframeNodeFlag.HasMaskReason |
                WireframeNodeFlag.HasBorder,
              x: 24,
              y: 140,
              w: 342,
              h: 48,
              borderRgba: 0x3b82f6ff,
              borderW: 2,
              maskReason: MaskReason.PasswordInput,
            },
            {
              nodeId: 4,
              parentId: 1,
              kind: WireframeNodeKind.Button,
              flags:
                WireframeNodeFlag.Visible |
                WireframeNodeFlag.Clickable |
                WireframeNodeFlag.HasBg |
                WireframeNodeFlag.HasRadius |
                WireframeNodeFlag.HasText |
                WireframeNodeFlag.HasTestId,
              x: 24,
              y: 210,
              w: 342,
              h: 48,
              bgRgba: 0x2563ebff,
              radiusDp: 8,
              textSid: 5, // "Continue"
              fontSp: 16,
              textStyle: 1,
              testIdSid: 6, // "btn_submit"
            },
          ],
        },
        {
          winId: 2,
          winFlags: WindowFlag.IsSecure,
          x: 0,
          y: 0,
          w: 390,
          h: 844,
          dimAlpha: 255,
          nodes: [],
        },
      ],
    },
    {
      type: 0x03,
      kind: 'TouchEvent',
      deltaTsMs: 420,
      phase: TouchPhase.Tap,
      pointerId: 0,
      xDp: 195,
      yDp: 234,
      targetNodeId: 4,
    },
    {
      type: 0x03,
      kind: 'TouchEvent',
      deltaTsMs: 650,
      phase: TouchPhase.Swipe,
      pointerId: 0,
      xDp: 300,
      yDp: 500,
      swipe: { endXDp: 80, endYDp: 500, direction: SwipeDirection.Left },
      targetNodeId: 1,
    },
    {
      type: 0x04,
      kind: 'ScrollEvent',
      deltaTsMs: 900,
      nodeId: 1,
      scrollX: 0,
      scrollY: 120,
      viewportH: 844,
      contentH: 2400,
    },
    {
      type: 0x05,
      kind: 'NavigationEvent',
      deltaTsMs: 1_200,
      routeSid: 8, // "/checkout"
      prevRouteSid: 7, // "/home"
      navType: NavigationType.Push,
    },
    {
      type: 0x06,
      kind: 'ViewportEvent',
      deltaTsMs: 1_500,
      wDp: 390,
      hDp: 844,
      orientation: RtrpOrientation.Portrait,
      kbVisible: true,
      kbHDp: 260,
      safeTop: 47,
      safeBottom: 34,
    },
    {
      type: 0x07,
      kind: 'MaskRegion',
      deltaTsMs: 1_600,
      winId: 1,
      boxes: [
        {
          x: 24,
          y: 140,
          w: 342,
          h: 48,
          reason: MaskReason.ExplicitMask,
        },
      ],
    },
    {
      type: 0x02,
      kind: 'DeltaFrame',
      deltaTsMs: 2_100,
      winId: 1,
      removedIds: [2],
      addedNodes: [],
      updatedNodes: [
        {
          nodeId: 4,
          flags: WireframeNodeFlag.Visible | WireframeNodeFlag.OpacityLt1,
          opacity: 180,
        },
      ],
    },
    {
      type: 0x09,
      kind: 'LifecycleEvent',
      deltaTsMs: 3_000,
      state: LifecycleState.Foreground,
      droppedCount: 0,
    },
    {
      type: 0x0a,
      kind: 'CustomMarker',
      deltaTsMs: 3_500,
      eventUuid: markerUuid,
      eventNameSid: 9, // "checkout_clicked"
    },
    ...(overrides.extraRecords ?? []),
  ];

  const bytes = encodeRtrpFrame({
    sessionId,
    windowId,
    chunkSeq: overrides.chunkSeq ?? 0,
    baseTsMs,
    endTsMs,
    platform: overrides.platform ?? RtrpPlatform.RnAndroid,
    captureMode: RtrpCaptureMode.MobileWireframe,
    compression: overrides.compression ?? RtrpCompression.DeflateRaw,
    viewportW: 390,
    viewportH: 844,
    densityX100: 275,
    orientation: RtrpOrientation.Portrait,
    sdkVer: overrides.sdkVer ?? '0.1.0',
    hasCrc32: true,
    isFinal: overrides.isFinal ?? true,
    hasFullSnapshot: overrides.hasFullSnapshot ?? true,
    mobileRecords: records,
  });

  const { header } = inspectRtrpHeader(bytes);
  return { bytes, sessionId, windowId, header, records };
}

export function buildGoldenMobileTilesFrame(
  overrides: GoldenMobileOverrides = {},
): {
  readonly bytes: Uint8Array;
  readonly sessionId: string;
  readonly windowId: string;
  readonly header: RtrpHeader;
  readonly records: readonly RtrpMobileRecord[];
} {
  const baseTsMs = overrides.baseTsMs ?? 1_766_289_610_000;
  const endTsMs = overrides.endTsMs ?? baseTsMs + 1_000;
  const sessionId = overrides.sessionId ?? generateUuidV7(baseTsMs);
  const windowId = overrides.windowId ?? generateUuidV7(baseTsMs);

  const records: RtrpMobileRecord[] = [
    {
      type: 0x08,
      kind: 'DirtyTileFrame',
      deltaTsMs: 50,
      winId: 1,
      fmt: DirtyTileFormat.Webp,
      scaleX100: 50,
      tiles: [
        {
          x: 16,
          y: 64,
          w: 128,
          h: 128,
          data: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
        },
      ],
    },
  ];

  const bytes = encodeRtrpFrame({
    sessionId,
    windowId,
    chunkSeq: overrides.chunkSeq ?? 0,
    baseTsMs,
    endTsMs,
    platform: overrides.platform ?? RtrpPlatform.Android,
    captureMode: RtrpCaptureMode.MobileWireframeTiles,
    compression: overrides.compression ?? RtrpCompression.DeflateRaw,
    viewportW: 360,
    viewportH: 800,
    densityX100: 200,
    orientation: RtrpOrientation.Portrait,
    sdkVer: overrides.sdkVer ?? '0.1.0',
    hasCrc32: true,
    isFinal: overrides.isFinal ?? true,
    hasFullSnapshot: overrides.hasFullSnapshot ?? true,
    mobileRecords: records,
  });

  const { header } = inspectRtrpHeader(bytes);
  return { bytes, sessionId, windowId, header, records };
}

export interface GoldenWebOverrides {
  readonly sessionId?: string;
  readonly windowId?: string;
  readonly chunkSeq?: number;
  readonly baseTsMs?: number;
  readonly endTsMs?: number;
  readonly compression?: RtrpCompressionCode;
  readonly isFinal?: boolean;
  readonly hasFullSnapshot?: boolean;
  readonly sdkVer?: string;
  readonly events?: readonly RrwebEvent[];
}

export function buildGoldenWebRrwebFrame(
  overrides: GoldenWebOverrides = {},
): {
  readonly bytes: Uint8Array;
  readonly sessionId: string;
  readonly windowId: string;
  readonly header: RtrpHeader;
  readonly events: readonly RrwebEvent[];
} {
  const baseTsMs = overrides.baseTsMs ?? 1_766_289_600_000;
  const endTsMs = overrides.endTsMs ?? baseTsMs + 3_000;
  const sessionId = overrides.sessionId ?? generateUuidV7(baseTsMs);
  const windowId = overrides.windowId ?? generateUuidV7(baseTsMs);

  const events: readonly RrwebEvent[] = overrides.events ?? [
    {
      type: 4, // Meta
      timestamp: baseTsMs,
      data: { href: 'https://app.ratata.test/checkout', width: 1280, height: 720 },
    },
    {
      type: 2, // FullSnapshot (masked input value)
      timestamp: baseTsMs + 100,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              tagName: 'input',
              attributes: { type: 'password', value: '****' },
              id: 2,
            },
          ],
        },
      },
    },
    {
      type: 3, // IncrementalSnapshot
      timestamp: baseTsMs + 1_500,
      data: { source: 2, type: 2, id: 2, x: 420, y: 310 },
    },
  ];

  const bytes = encodeRtrpFrame({
    sessionId,
    windowId,
    chunkSeq: overrides.chunkSeq ?? 0,
    baseTsMs,
    endTsMs,
    platform: RtrpPlatform.Web,
    captureMode: RtrpCaptureMode.WebRrwebNdjson,
    compression: overrides.compression ?? RtrpCompression.Gzip,
    viewportW: 1280,
    viewportH: 720,
    densityX100: 100,
    orientation: RtrpOrientation.Portrait,
    sdkVer: overrides.sdkVer ?? '0.1.0',
    hasCrc32: true,
    isFinal: overrides.isFinal ?? true,
    hasFullSnapshot: overrides.hasFullSnapshot ?? true,
    rrwebEvents: events,
  });

  const { header } = inspectRtrpHeader(bytes);
  return { bytes, sessionId, windowId, header, events };
}

export function buildMultiChunkSession(
  chunkCount: number,
  overrides: {
    readonly sessionId?: string;
    readonly windowId?: string;
    readonly mode?: 'web' | 'mobile';
    readonly baseTsMs?: number;
    readonly chunkDurationMs?: number;
    readonly compression?: RtrpCompressionCode;
  } = {},
): Array<{
  readonly sessionId: string;
  readonly windowId: string;
  readonly chunkSeq: number;
  readonly bytes: Uint8Array;
  readonly baseTsMs: number;
  readonly endTsMs: number;
}> {
  const startTs = overrides.baseTsMs ?? 1_766_289_600_000;
  const duration = overrides.chunkDurationMs ?? 5_000;
  const sessionId = overrides.sessionId ?? generateUuidV7(startTs);
  const windowId = overrides.windowId ?? generateUuidV7(startTs);
  const mode = overrides.mode ?? 'web';
  const chunks: Array<{
    readonly sessionId: string;
    readonly windowId: string;
    readonly chunkSeq: number;
    readonly bytes: Uint8Array;
    readonly baseTsMs: number;
    readonly endTsMs: number;
  }> = [];

  for (let seq = 0; seq < chunkCount; seq++) {
    const baseTsMs = startTs + seq * duration;
    const endTsMs = baseTsMs + duration - 1;
    const isFinal = seq === chunkCount - 1;
    const hasFullSnapshot = seq === 0;

    const bytes =
      mode === 'web'
        ? buildGoldenWebRrwebFrame({
            sessionId,
            windowId,
            chunkSeq: seq,
            baseTsMs,
            endTsMs,
            compression: overrides.compression ?? RtrpCompression.Gzip,
            isFinal,
            hasFullSnapshot,
          }).bytes
        : buildGoldenMobileWireframeFrame({
            sessionId,
            windowId,
            chunkSeq: seq,
            baseTsMs,
            endTsMs,
            compression: overrides.compression ?? RtrpCompression.DeflateRaw,
            isFinal,
            hasFullSnapshot,
          }).bytes;

    chunks.push({ sessionId, windowId, chunkSeq: seq, bytes, baseTsMs, endTsMs });
  }

  return chunks;
}

// =============================================================================
// Adversarial & Corrupt Frame Constructors (Tier 2 Security & Resilience)
// =============================================================================

function recomputeFrameCrc(frame: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(frame);
  const view = makeDataView(copy);
  const crcOffset = copy.byteLength - 4;
  const crc = computeCrc32(copy.subarray(0, crcOffset));
  view.setUint32(crcOffset, crc, true);
  return copy;
}

function buildRawCustomFrame(opts: {
  readonly compression: RtrpCompressionCode;
  readonly captureMode: RtrpCaptureModeCode;
  readonly platform?: RtrpPlatformCode;
  readonly claimedUncompressedLen: number;
  readonly compressedPayload: Uint8Array;
  readonly baseTsMs?: number;
  readonly endTsMs?: number;
  readonly flagsOverride?: number;
  readonly hasCrc32?: boolean;
  readonly headerExtension?: Uint8Array;
}): Uint8Array {
  const sdkVerBytes = utf8Encoder.encode('0.1.0');
  const headerExt = opts.headerExtension ?? new Uint8Array(0);
  const headerLen = RTRP_MIN_HEADER_BODY_LEN + sdkVerBytes.byteLength + headerExt.byteLength;
  const hasCrc32 = opts.hasCrc32 ?? true;
  const flagsByte =
    opts.flagsOverride ??
    ((opts.compression & 0x03) |
      ((opts.captureMode & 0x03) << 2) |
      (hasCrc32 ? 0x10 : 0) |
      0x20 |
      0x40);
  const platform =
    opts.platform ??
    (opts.captureMode === RtrpCaptureMode.WebRrwebNdjson
      ? RtrpPlatform.Web
      : RtrpPlatform.Android);
  const now = Date.now();
  const baseTsMs = opts.baseTsMs ?? now;
  const endTsMs = opts.endTsMs ?? baseTsMs + 1_000;

  const totalLen =
    RTRP_PREFIX_AND_LEN_BYTES + headerLen + opts.compressedPayload.byteLength + (hasCrc32 ? 4 : 0);
  const frame = new Uint8Array(totalLen);
  const view = makeDataView(frame);

  frame.set(RTRP_MAGIC_BYTES, 0);
  frame[4] = RTRP_VERSION_1;
  frame[5] = flagsByte;
  view.setUint16(6, headerLen, true);
  frame.set(uuidToBytes(generateUuidV7()), 8);
  frame.set(uuidToBytes(generateUuidV7()), 24);
  view.setUint32(40, 0, true);
  view.setBigUint64(44, BigInt(Math.trunc(baseTsMs)), true);
  view.setBigUint64(52, BigInt(Math.trunc(endTsMs)), true);
  frame[60] = platform & 0xff;
  view.setUint16(61, platform === RtrpPlatform.Web ? 1280 : 390, true);
  view.setUint16(63, platform === RtrpPlatform.Web ? 720 : 844, true);
  view.setUint16(65, platform === RtrpPlatform.Web ? 100 : 275, true);
  frame[67] = RtrpOrientation.Portrait;
  frame[68] = sdkVerBytes.byteLength;
  frame.set(sdkVerBytes, 69);

  const lenOffset = 69 + sdkVerBytes.byteLength;
  view.setUint32(lenOffset, opts.claimedUncompressedLen >>> 0, true);
  view.setUint32(lenOffset + 4, opts.compressedPayload.byteLength >>> 0, true);
  if (headerExt.byteLength > 0) {
    frame.set(headerExt, lenOffset + 8);
  }

  const payloadOffset = RTRP_PREFIX_AND_LEN_BYTES + headerLen;
  frame.set(opts.compressedPayload, payloadOffset);

  if (hasCrc32) {
    const crcOffset = payloadOffset + opts.compressedPayload.byteLength;
    view.setUint32(crcOffset, computeCrc32(frame.subarray(0, crcOffset)), true);
  }

  return frame;
}

export function buildHeaderZipBombFrame(
  opts: {
    readonly claimedUncompressedLen?: number;
    readonly compression?: RtrpCompressionCode;
  } = {},
): Uint8Array {
  const compression = opts.compression ?? RtrpCompression.DeflateRaw;
  const smallCompressed = compressPayload(new Uint8Array(64), compression);
  return buildRawCustomFrame({
    compression,
    captureMode: RtrpCaptureMode.MobileWireframe,
    claimedUncompressedLen: opts.claimedUncompressedLen ?? 10_000_000,
    compressedPayload: smallCompressed,
  });
}

export function buildDeceptiveZipBombFrame(
  opts: {
    readonly claimedUncompressedLen?: number;
    readonly actualExpandedLen?: number;
    readonly compression?: RtrpCompressionCode;
  } = {},
): Uint8Array {
  const compression = opts.compression ?? RtrpCompression.DeflateRaw;
  const actualExpandedLen = opts.actualExpandedLen ?? 3_145_728; // 3 MiB (> 2 MiB hard ceiling)
  const zeros = new Uint8Array(actualExpandedLen);
  const compressedPayload = compressPayload(zeros, compression);
  return buildRawCustomFrame({
    compression,
    captureMode: RtrpCaptureMode.MobileWireframe,
    claimedUncompressedLen: opts.claimedUncompressedLen ?? 1_024, // Benign lie <= 2 MiB
    compressedPayload,
  });
}

export function buildOversizedCompressedFrame(
  opts: { readonly compressedLen?: number } = {},
): Uint8Array {
  const len = opts.compressedLen ?? RTRP_MAX_COMPRESSED_LEN + 1;
  return buildRawCustomFrame({
    compression: RtrpCompression.None,
    captureMode: RtrpCaptureMode.MobileWireframe,
    claimedUncompressedLen: len,
    compressedPayload: new Uint8Array(len),
  });
}

export function buildBadMagicFrame(badMagic: string | Uint8Array = 'NOPE'): Uint8Array {
  const valid = buildGoldenMobileWireframeFrame().bytes;
  const copy = Uint8Array.from(valid);
  const magicBytes = typeof badMagic === 'string' ? utf8Encoder.encode(badMagic) : badMagic;
  copy.set(magicBytes.subarray(0, 4), 0);
  return recomputeFrameCrc(copy);
}

export function buildBadVersionFrame(version = 99): Uint8Array {
  const valid = buildGoldenMobileWireframeFrame().bytes;
  const copy = Uint8Array.from(valid);
  copy[4] = version & 0xff;
  return recomputeFrameCrc(copy);
}

export function buildCorruptedCrcFrame(
  opts: { readonly flipPayloadInstead?: boolean } = {},
): Uint8Array {
  const valid = buildGoldenMobileWireframeFrame().bytes;
  const copy = Uint8Array.from(valid);
  if (opts.flipPayloadInstead) {
    const inspection = inspectRtrpHeader(copy);
    const idx = inspection.payloadOffset;
    copy[idx] = (copy[idx] ?? 0) ^ 0xff;
  } else {
    const lastIdx = copy.byteLength - 1;
    copy[lastIdx] = (copy[lastIdx] ?? 0) ^ 0x55;
  }
  return copy;
}

export function buildUnknownRecordTypeFrame(
  opts: { readonly unknownType?: number; readonly unknownPayload?: Uint8Array } = {},
): Uint8Array {
  const unknownType = opts.unknownType ?? 0x7e;
  const unknownPayload =
    opts.unknownPayload ?? new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const records: RtrpMobileRecord[] = [
    {
      type: 0x01,
      kind: 'Keyframe',
      deltaTsMs: 0,
      windows: [
        {
          winId: 1,
          winFlags: WindowFlag.IsFocused,
          x: 0,
          y: 0,
          w: 390,
          h: 844,
          dimAlpha: 0,
          nodes: [
            {
              nodeId: 1,
              parentId: 0,
              kind: WireframeNodeKind.Container,
              flags: WireframeNodeFlag.Visible,
              x: 0,
              y: 0,
              w: 390,
              h: 844,
            },
          ],
        },
      ],
    },
    {
      type: unknownType,
      kind: 'Unknown',
      deltaTsMs: 100,
      rawPayload: unknownPayload,
    },
    {
      type: 0x03,
      kind: 'TouchEvent',
      deltaTsMs: 250,
      phase: TouchPhase.Tap,
      pointerId: 1,
      xDp: 50,
      yDp: 80,
      targetNodeId: 1,
    },
  ];
  return encodeRtrpFrame({
    sessionId: generateUuidV7(),
    windowId: generateUuidV7(),
    chunkSeq: 0,
    baseTsMs: 1_766_289_600_000,
    endTsMs: 1_766_289_601_000,
    platform: RtrpPlatform.Android,
    captureMode: RtrpCaptureMode.MobileWireframe,
    compression: RtrpCompression.DeflateRaw,
    viewportW: 390,
    viewportH: 844,
    mobileRecords: records,
  });
}

export function buildForbiddenMaskedTextFrame(
  opts: { readonly canaryText?: string } = {},
): Uint8Array {
  const canaryText = opts.canaryText ?? 'CANARY_MASKED_LEAK_9981';
  const records: RtrpMobileRecord[] = [
    {
      type: 0x0f,
      kind: 'StringTableAppend',
      deltaTsMs: 0,
      strings: [canaryText],
    },
    {
      type: 0x01,
      kind: 'Keyframe',
      deltaTsMs: 10,
      windows: [
        {
          winId: 1,
          winFlags: WindowFlag.IsFocused,
          x: 0,
          y: 0,
          w: 390,
          h: 844,
          dimAlpha: 0,
          nodes: [
            {
              nodeId: 10,
              parentId: 0,
              kind: WireframeNodeKind.Input,
              flags:
                WireframeNodeFlag.Visible |
                WireframeNodeFlag.Masked |
                WireframeNodeFlag.HasText,
              x: 16,
              y: 120,
              w: 300,
              h: 44,
              textSid: 1, // 1-based string table
              fontSp: 16,
              textStyle: 0,
            },
          ],
        },
      ],
    },
  ];
  return encodeRtrpFrame({
    sessionId: generateUuidV7(),
    windowId: generateUuidV7(),
    chunkSeq: 0,
    baseTsMs: 1_766_289_600_000,
    endTsMs: 1_766_289_601_000,
    platform: RtrpPlatform.RnAndroid,
    captureMode: RtrpCaptureMode.MobileWireframe,
    compression: RtrpCompression.DeflateRaw,
    viewportW: 390,
    viewportH: 844,
    mobileRecords: records,
    allowForbiddenMaskedText: true,
  });
}

export function buildTruncatedFrame(validFrame: Uint8Array, keepBytes: number): Uint8Array {
  return Uint8Array.from(
    validFrame.subarray(0, Math.max(0, Math.min(keepBytes, validFrame.byteLength))),
  );
}

export function buildReservedFlagSetFrame(): Uint8Array {
  const valid = buildGoldenMobileWireframeFrame().bytes;
  const copy = Uint8Array.from(valid);
  copy[5] = (copy[5] ?? 0) | 0x80;
  return recomputeFrameCrc(copy);
}

export function buildHeaderExtensionFrame(extBytes: Uint8Array): Uint8Array {
  const golden = buildGoldenMobileWireframeFrame();
  return encodeRtrpFrame({
    sessionId: golden.sessionId,
    windowId: golden.windowId,
    chunkSeq: 0,
    baseTsMs: golden.header.baseTsMs,
    endTsMs: golden.header.endTsMs,
    platform: RtrpPlatform.RnAndroid,
    captureMode: RtrpCaptureMode.MobileWireframe,
    compression: RtrpCompression.DeflateRaw,
    viewportW: 390,
    viewportH: 844,
    headerExtension: extBytes,
    mobileRecords: golden.records,
  });
}

// =============================================================================
// Canonical .rpack ("RPAK" / "KAPR") Container Encoder & Parser (docs/protocol.md § 5)
// =============================================================================

function startsWithBytes(buf: Uint8Array, prefix: Uint8Array, offset = 0): boolean {
  if (offset + prefix.byteLength > buf.byteLength) {
    return false;
  }
  for (let i = 0; i < prefix.byteLength; i++) {
    if (buf[offset + i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

export function encodeRpackContainer(
  frames: readonly Uint8Array[],
  opts: { readonly createdAtMs?: number; readonly hasIndexCrc32?: boolean } = {},
): Uint8Array {
  if (frames.length > RPACK_MAX_ENTRIES) {
    throw new RtrpError(
      'INVALID_RPACK',
      `Entry count ${frames.length} exceeds RPACK_MAX_ENTRIES (${RPACK_MAX_ENTRIES})`,
    );
  }
  const createdAtMs = opts.createdAtMs ?? Date.now();
  const hasIndexCrc32 = opts.hasIndexCrc32 ?? true;

  let dataBytesLen = 0;
  const inspectedList: Array<{ readonly frame: Uint8Array; readonly header: RtrpHeader; readonly crc32: number }> = [];
  for (const frame of frames) {
    const { header, expectedFrameLength, crc32Valid } = inspectRtrpHeader(frame);
    if (frame.byteLength !== expectedFrameLength) {
      throw new RtrpError(
        'INVALID_RPACK',
        `Cannot pack frame with length ${frame.byteLength} (expected ${expectedFrameLength})`,
      );
    }
    if (crc32Valid === false) {
      throw new RtrpError(
        'CRC32_MISMATCH',
        'Cannot pack RTRP frame with invalid CRC-32 trailer',
      );
    }
    inspectedList.push({ frame, header, crc32: computeCrc32(frame) });
    dataBytesLen += frame.byteLength;
  }

  const indexOffset = RPACK_HEADER_LEN + dataBytesLen;
  const indexLen = 4 + frames.length * RPACK_INDEX_ENTRY_LEN;
  const totalLen = indexOffset + indexLen + RPACK_TAIL_LEN;

  const out = new Uint8Array(totalLen);
  const view = makeDataView(out);

  // 1. 16-byte File Header ("RPAK")
  out.set(RPACK_MAGIC_BYTES, 0);
  out[4] = RPACK_VERSION_1;
  out[5] = hasIndexCrc32 ? 0x01 : 0x00;
  out[6] = 0;
  out[7] = 0;
  view.setBigUint64(8, BigInt(Math.trunc(createdAtMs)), true);

  // 2. Data Region + 3. Footer Index Table
  view.setUint32(indexOffset, frames.length >>> 0, true);
  let dataPos = RPACK_HEADER_LEN;
  let idxPos = indexOffset + 4;

  for (const item of inspectedList) {
    out.set(item.frame, dataPos);

    out.set(uuidToBytes(item.header.sessionId), idxPos);
    out.set(uuidToBytes(item.header.windowId), idxPos + 16);
    view.setUint32(idxPos + 32, item.header.chunkSeq >>> 0, true);
    view.setUint32(idxPos + 36, item.frame.byteLength >>> 0, true);
    view.setBigUint64(idxPos + 40, BigInt(dataPos), true);
    view.setBigUint64(idxPos + 48, BigInt(Math.trunc(item.header.baseTsMs)), true);
    view.setBigUint64(idxPos + 56, BigInt(Math.trunc(item.header.endTsMs)), true);
    out[idxPos + 64] = item.header.flags.captureMode & 0xff;
    out[idxPos + 65] = item.header.flags.compression & 0xff;
    const chunkFlags =
      (item.header.flags.hasFullSnapshot ? 0x01 : 0) | (item.header.flags.isFinal ? 0x02 : 0);
    out[idxPos + 66] = chunkFlags;
    out[idxPos + 67] = item.header.platform & 0xff;
    view.setUint32(idxPos + 68, item.crc32 >>> 0, true);

    dataPos += item.frame.byteLength;
    idxPos += RPACK_INDEX_ENTRY_LEN;
  }

  // 4. 24-byte Tail Descriptor ("KAPR")
  const indexCrc32 = hasIndexCrc32
    ? computeCrc32(out.subarray(indexOffset, indexOffset + indexLen))
    : 0;
  const tailOffset = indexOffset + indexLen;
  view.setBigUint64(tailOffset, BigInt(indexOffset), true);
  view.setUint32(tailOffset + 8, indexLen >>> 0, true);
  view.setUint32(tailOffset + 12, indexCrc32 >>> 0, true);
  out.set(RPACK_TAIL_MAGIC_BYTES, tailOffset + 16);
  out[tailOffset + 20] = RPACK_VERSION_1;
  out[tailOffset + 21] = 0;
  out[tailOffset + 22] = 0;
  out[tailOffset + 23] = 0;

  return out;
}

export function parseRpackContainer(
  rawBytes: Uint8Array,
  opts: RtrpDecodeOptions = {},
): ParsedRpackContainer {
  if (rawBytes.byteLength < RPACK_MIN_LEN) {
    throw new RtrpError(
      'INVALID_RPACK',
      `.rpack container length ${rawBytes.byteLength} is below minimum ${RPACK_MIN_LEN}`,
    );
  }
  if (!startsWithBytes(rawBytes, RPACK_MAGIC_BYTES, 0)) {
    throw new RtrpError('INVALID_MAGIC', '.rpack container missing "RPAK" magic');
  }
  const view = makeDataView(rawBytes);

  const version = rawBytes[4] ?? 0;
  if (version !== RPACK_VERSION_1) {
    throw new RtrpError('UNSUPPORTED_VERSION', `Unsupported .rpack version: ${version}`);
  }
  const flags = rawBytes[5] ?? 0;
  if ((flags & ~0x01) !== 0) {
    throw new RtrpError('RESERVED_FLAG_SET', `Reserved .rpack header flags set: 0x${flags.toString(16)}`);
  }
  if ((rawBytes[6] ?? 0) !== 0 || (rawBytes[7] ?? 0) !== 0) {
    throw new RtrpError('INVALID_RPACK', 'Non-zero reserved header bytes in .rpack');
  }
  const hasIndexCrc32 = (flags & 0x01) !== 0;
  const createdAtMs = Number(view.getBigUint64(8, true));

  const tailOffset = rawBytes.byteLength - RPACK_TAIL_LEN;
  if (!startsWithBytes(rawBytes, RPACK_TAIL_MAGIC_BYTES, tailOffset + 16)) {
    throw new RtrpError('INVALID_RPACK', '.rpack tail missing "KAPR" magic');
  }
  const tailVersion = rawBytes[tailOffset + 20] ?? 0;
  if (tailVersion !== version) {
    throw new RtrpError(
      'INVALID_RPACK',
      `.rpack tail version (${tailVersion}) does not match header version (${version})`,
    );
  }
  if (
    (rawBytes[tailOffset + 21] ?? 0) !== 0 ||
    (rawBytes[tailOffset + 22] ?? 0) !== 0 ||
    (rawBytes[tailOffset + 23] ?? 0) !== 0
  ) {
    throw new RtrpError('INVALID_RPACK', 'Non-zero reserved tail bytes in .rpack');
  }

  const indexOffsetBig = view.getBigUint64(tailOffset, true);
  const indexLen = view.getUint32(tailOffset + 8, true);
  const indexCrc32 = view.getUint32(tailOffset + 12, true);
  const indexOffset = Number(indexOffsetBig);

  if (
    indexOffsetBig < BigInt(RPACK_HEADER_LEN) ||
    indexLen < 4 ||
    indexOffsetBig + BigInt(indexLen) !== BigInt(tailOffset)
  ) {
    throw new RtrpError(
      'INVALID_RPACK',
      `Invalid .rpack index bounds (indexOffset=${indexOffset}, indexLen=${indexLen}, tailOffset=${tailOffset})`,
    );
  }

  const indexSlice = rawBytes.subarray(indexOffset, indexOffset + indexLen);
  let indexCrcValid = true;
  if (hasIndexCrc32) {
    const computedIndexCrc = computeCrc32(indexSlice);
    indexCrcValid = computedIndexCrc === indexCrc32;
    if (!indexCrcValid) {
      throw new RtrpError(
        'CRC32_MISMATCH',
        `.rpack index CRC-32 mismatch: stored=0x${indexCrc32.toString(16)}, computed=0x${computedIndexCrc.toString(16)}`,
      );
    }
  } else if (indexCrc32 !== 0) {
    throw new RtrpError(
      'INVALID_RPACK',
      `.rpack index_crc32 MUST be 0 when HAS_INDEX_CRC32 flag is unset (got 0x${indexCrc32.toString(16)})`,
    );
  }

  const entryCount = view.getUint32(indexOffset, true);
  if (entryCount > RPACK_MAX_ENTRIES || 4 + entryCount * RPACK_INDEX_ENTRY_LEN !== indexLen) {
    throw new RtrpError(
      'INVALID_RPACK',
      `.rpack entry_count=${entryCount} inconsistent with index_len=${indexLen}`,
    );
  }

  const indexEntries: RpackIndexEntry[] = [];
  const frames: RtrpStreamFrameEntry[] = [];

  for (let i = 0; i < entryCount; i++) {
    const pos = indexOffset + 4 + i * RPACK_INDEX_ENTRY_LEN;
    const sessionId = bytesToUuid(rawBytes.subarray(pos, pos + 16));
    const windowId = bytesToUuid(rawBytes.subarray(pos + 16, pos + 32));
    const chunkSeq = view.getUint32(pos + 32, true);
    const byteLen = view.getUint32(pos + 36, true);
    const byteOffsetBig = view.getBigUint64(pos + 40, true);
    const startTsBig = view.getBigUint64(pos + 48, true);
    const endTsBig = view.getBigUint64(pos + 56, true);
    const captureModeRaw = rawBytes[pos + 64] ?? 0;
    const compressionRaw = rawBytes[pos + 65] ?? 0;
    const chunkFlags = rawBytes[pos + 66] ?? 0;
    const platformRaw = rawBytes[pos + 67] ?? 0;
    const chunkCrc32 = view.getUint32(pos + 68, true);

    if (
      byteOffsetBig < BigInt(RPACK_HEADER_LEN) ||
      byteOffsetBig + BigInt(byteLen) > indexOffsetBig
    ) {
      throw new RtrpError('INVALID_RPACK', `.rpack entry #${i} byte range out of data region bounds`);
    }
    if (endTsBig < startTsBig) {
      throw new RtrpError('INVALID_TIME_RANGE', `.rpack entry #${i} end_ts_ms < start_ts_ms`);
    }
    if (captureModeRaw > 2) {
      throw new RtrpError('INVALID_CAPTURE_MODE', `.rpack entry #${i} invalid capture_mode=${captureModeRaw}`);
    }
    if (compressionRaw > 3) {
      throw new RtrpError('INVALID_RPACK', `.rpack entry #${i} invalid compression=${compressionRaw}`);
    }
    if ((chunkFlags & ~0x03) !== 0) {
      throw new RtrpError('RESERVED_FLAG_SET', `.rpack entry #${i} reserved chunk_flags set`);
    }
    if (platformRaw < 1 || platformRaw > 5) {
      throw new RtrpError('INVALID_PLATFORM', `.rpack entry #${i} invalid platform=${platformRaw}`);
    }

    const byteOffset = Number(byteOffsetBig);
    const entrySlice = rawBytes.subarray(byteOffset, byteOffset + byteLen);
    const actualChunkCrc = computeCrc32(entrySlice);
    if (actualChunkCrc !== chunkCrc32) {
      throw new RtrpError(
        'CRC32_MISMATCH',
        `.rpack entry #${i} chunk_crc32 mismatch: stored=0x${chunkCrc32.toString(16)}, computed=0x${actualChunkCrc.toString(16)}`,
      );
    }

    const decodedFrame = decodeRtrpFrame(entrySlice, { ...opts, allowTrailingBytes: false });
    const entryStartTsMs = Number(startTsBig);
    const entryEndTsMs = Number(endTsBig);
    const entryHasFullSnapshot = (chunkFlags & 0x01) !== 0;
    const entryIsFinal = (chunkFlags & 0x02) !== 0;

    // Cross-check all 10 footer index entry metadata fields against decoded RTRP header (parity with ratata-core)
    const h = decodedFrame.header;
    const mismatches: string[] = [];
    if (h.sessionId !== sessionId) mismatches.push(`sessionId (${sessionId} != ${h.sessionId})`);
    if (h.windowId !== windowId) mismatches.push(`windowId (${windowId} != ${h.windowId})`);
    if (h.chunkSeq !== chunkSeq) mismatches.push(`chunkSeq (${chunkSeq} != ${h.chunkSeq})`);
    if (h.baseTsMs !== entryStartTsMs) mismatches.push(`startTsMs (${entryStartTsMs} != ${h.baseTsMs})`);
    if (h.endTsMs !== entryEndTsMs) mismatches.push(`endTsMs (${entryEndTsMs} != ${h.endTsMs})`);
    if (h.flags.captureMode !== captureModeRaw) {
      mismatches.push(`captureMode (${captureModeRaw} != ${h.flags.captureMode})`);
    }
    if (h.flags.compression !== compressionRaw) {
      mismatches.push(`compression (${compressionRaw} != ${h.flags.compression})`);
    }
    if (h.flags.hasFullSnapshot !== entryHasFullSnapshot) {
      mismatches.push(`hasFullSnapshot (${String(entryHasFullSnapshot)} != ${String(h.flags.hasFullSnapshot)})`);
    }
    if (h.flags.isFinal !== entryIsFinal) {
      mismatches.push(`isFinal (${String(entryIsFinal)} != ${String(h.flags.isFinal)})`);
    }
    if (h.platform !== platformRaw) {
      mismatches.push(`platform (${platformRaw} != ${h.platform})`);
    }
    if (mismatches.length > 0) {
      throw new RtrpError(
        'INVALID_RPACK',
        `.rpack entry #${i} metadata mismatch against RTRP header: ${mismatches.join(', ')}`,
      );
    }

    indexEntries.push({
      sessionId,
      windowId,
      chunkSeq,
      byteLen,
      byteOffset,
      startTsMs: entryStartTsMs,
      endTsMs: entryEndTsMs,
      captureMode: captureModeRaw as RtrpCaptureModeCode,
      compression: compressionRaw as RtrpCompressionCode,
      chunkFlags,
      hasFullSnapshot: entryHasFullSnapshot,
      isFinal: entryIsFinal,
      platform: platformRaw as RtrpPlatformCode,
      chunkCrc32,
    });
    frames.push({
      frame: decodedFrame,
      byteOffset,
      byteLength: byteLen,
    });
  }

  return {
    header: {
      version,
      flags,
      hasIndexCrc32,
      createdAtMs,
    },
    tail: {
      indexOffset,
      indexLen,
      indexCrc32,
      version: tailVersion,
    },
    indexEntries,
    frames,
    indexCrcValid,
  };
}

// =============================================================================
// .rpack Multi-Session Bundle Inspector & Privacy Zero-Leak Scanner
// =============================================================================

export function inspectRpackObject(
  rawBytes: Uint8Array,
  opts: { readonly maxDecompressedBytes?: number } = {},
): RpackInspectionResult {
  const maxDecompressed = opts.maxDecompressedBytes ?? 16 * 1024 * 1024;
  const decompressedBlobs: Uint8Array[] = [];
  let fzstdVerified = false;

  // Case 0: Canonical "RPAK" / "KAPR" container (docs/protocol.md § 5)
  if (startsWithBytes(rawBytes, RPACK_MAGIC_BYTES)) {
    const parsed = parseRpackContainer(rawBytes, {
      strictPrivacyInvariant: false,
      verifyFzstd: true,
    });
    const sessionIds = [...new Set(parsed.frames.map((f) => f.frame.header.sessionId))];
    for (const entry of parsed.frames) {
      decompressedBlobs.push(entry.frame.rawPayload);
      if (entry.frame.fzstdVerified) {
        fzstdVerified = true;
      }
    }
    return {
      format: 'rpak',
      rawByteLength: rawBytes.byteLength,
      frames: parsed.frames,
      sessionIds,
      decompressedBlobs,
      fzstdVerified,
      rpakHeader: parsed.header,
      rpakTail: parsed.tail,
      rpakEntries: parsed.indexEntries,
      rpakIndexCrcValid: parsed.indexCrcValid,
    };
  }

  // Case 1: Concatenated raw RTRP frames
  if (startsWithBytes(rawBytes, RTRP_MAGIC_BYTES)) {
    const stream = decodeRtrpStream(rawBytes, {
      strictPrivacyInvariant: false,
      verifyFzstd: true,
    });
    const sessionIds = [...new Set(stream.frames.map((f) => f.frame.header.sessionId))];
    for (const entry of stream.frames) {
      decompressedBlobs.push(entry.frame.rawPayload);
      if (entry.frame.fzstdVerified) {
        fzstdVerified = true;
      }
    }
    return {
      format: 'rtrp-concat',
      rawByteLength: rawBytes.byteLength,
      frames: stream.frames,
      sessionIds,
      decompressedBlobs,
      fzstdVerified,
    };
  }

  // Case 2: Outer Zstd frame(s) — including multi-frame concatenated Zstd .rpack ([zstd(s1)][zstd(s2)]...)
  if (startsWithBytes(rawBytes, ZSTD_MAGIC_BYTES)) {
    const zstdStream = decompressZstdStreamBounded(rawBytes, maxDecompressed, true);
    fzstdVerified = zstdStream.fzstdVerified;
    const outerRaw = zstdStream.combined;
    decompressedBlobs.push(outerRaw);

    if (startsWithBytes(outerRaw, RPACK_MAGIC_BYTES)) {
      const parsed = parseRpackContainer(outerRaw, {
        strictPrivacyInvariant: false,
        verifyFzstd: true,
      });
      const sessionIds = [...new Set(parsed.frames.map((f) => f.frame.header.sessionId))];
      for (const entry of parsed.frames) {
        decompressedBlobs.push(entry.frame.rawPayload);
      }
      return {
        format: 'zstd-wrapped-rtrp',
        rawByteLength: rawBytes.byteLength,
        frames: parsed.frames,
        sessionIds,
        decompressedBlobs,
        fzstdVerified,
        rpakHeader: parsed.header,
        rpakTail: parsed.tail,
        rpakEntries: parsed.indexEntries,
        rpakIndexCrcValid: parsed.indexCrcValid,
      };
    }

    if (startsWithBytes(outerRaw, RTRP_MAGIC_BYTES)) {
      const stream = decodeRtrpStream(outerRaw, {
        strictPrivacyInvariant: false,
        verifyFzstd: true,
      });
      const sessionIds = [...new Set(stream.frames.map((f) => f.frame.header.sessionId))];
      for (const entry of stream.frames) {
        decompressedBlobs.push(entry.frame.rawPayload);
      }
      return {
        format: 'zstd-wrapped-rtrp',
        rawByteLength: rawBytes.byteLength,
        frames: stream.frames,
        sessionIds,
        decompressedBlobs,
        fzstdVerified,
      };
    }

    // Fallback: decode RTRP frames across individual Zstd segments if some segments wrap RTRP
    const segmentFrames: RtrpStreamFrameEntry[] = [];
    let segOffset = 0;
    for (const seg of zstdStream.segments) {
      if (startsWithBytes(seg, RTRP_MAGIC_BYTES)) {
        try {
          const stream = decodeRtrpStream(seg, {
            strictPrivacyInvariant: false,
            verifyFzstd: true,
          });
          for (const entry of stream.frames) {
            segmentFrames.push({
              frame: entry.frame,
              byteOffset: segOffset + entry.byteOffset,
              byteLength: entry.byteLength,
            });
            decompressedBlobs.push(entry.frame.rawPayload);
          }
        } catch {
          // Non-RTRP segment
        }
      }
      segOffset += seg.byteLength;
    }

    if (segmentFrames.length > 0) {
      const sessionIds = [...new Set(segmentFrames.map((f) => f.frame.header.sessionId))];
      return {
        format: 'zstd-wrapped-rtrp',
        rawByteLength: rawBytes.byteLength,
        frames: segmentFrames,
        sessionIds,
        decompressedBlobs,
        fzstdVerified,
      };
    }

    return {
      format: 'zstd-raw',
      rawByteLength: rawBytes.byteLength,
      frames: [],
      sessionIds: [],
      decompressedBlobs,
      fzstdVerified,
    };
  }

  // Case 3: Arbitrary container header — scan embedded Zstd streams FIRST so RFC 8878 Zstd RAW
  // blocks (storing literal "RTRP" bytes verbatim) never short-circuit embedded Zstd discovery or
  // double-decode; then scan uncovered raw RTRP frames and stable-sort by wire offset.
  const foundFrames: RtrpStreamFrameEntry[] = [];
  const buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const coveredZstdRanges: Array<readonly [number, number]> = [];
  const unmatchedZstdBlobs: Array<{ readonly offset: number; readonly blob: Uint8Array }> = [];
  let foundViaEmbeddedZstd = false;

  const collectEmbeddedRtrp = (blob: Uint8Array, baseOffset: number): boolean => {
    if (startsWithBytes(blob, RPACK_MAGIC_BYTES)) {
      try {
        const parsed = parseRpackContainer(blob, {
          strictPrivacyInvariant: false,
          verifyFzstd: true,
        });
        for (const entry of parsed.frames) {
          foundFrames.push({
            frame: entry.frame,
            byteOffset: baseOffset,
            byteLength: entry.byteLength,
          });
          decompressedBlobs.push(entry.frame.rawPayload);
          if (entry.frame.fzstdVerified) {
            fzstdVerified = true;
          }
        }
        return parsed.frames.length > 0;
      } catch (err) {
        if (err instanceof RtrpError && err.code === 'ZIP_BOMB_DETECTED') {
          throw err;
        }
        return false;
      }
    }
    if (startsWithBytes(blob, RTRP_MAGIC_BYTES)) {
      try {
        const inner = decodeRtrpStream(blob, {
          strictPrivacyInvariant: false,
          verifyFzstd: true,
        });
        for (const entry of inner.frames) {
          foundFrames.push({
            frame: entry.frame,
            byteOffset: baseOffset,
            byteLength: entry.byteLength,
          });
          decompressedBlobs.push(entry.frame.rawPayload);
          if (entry.frame.fzstdVerified) {
            fzstdVerified = true;
          }
        }
        return inner.frames.length > 0;
      } catch (err) {
        if (err instanceof RtrpError && err.code === 'ZIP_BOMB_DETECTED') {
          throw err;
        }
        return false;
      }
    }
    return false;
  };

  let zSearchPos = 0;
  while (zSearchPos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC_BYTES, zSearchPos);
    if (idx === -1) break;
    let consumed = 0;
    try {
      const zStream = decompressZstdStreamBounded(
        rawBytes.subarray(idx),
        maxDecompressed,
        true,
        true,
      );
      consumed = zStream.bytesConsumed;
      let matched = collectEmbeddedRtrp(zStream.combined, idx);
      if (!matched && zStream.segments.length > 1) {
        for (const seg of zStream.segments) {
          if (collectEmbeddedRtrp(seg, idx)) {
            matched = true;
          }
        }
      }
      if (matched) {
        foundViaEmbeddedZstd = true;
        decompressedBlobs.push(zStream.combined);
        if (zStream.fzstdVerified) {
          fzstdVerified = true;
        }
        if (consumed > 0) {
          coveredZstdRanges.push([idx, idx + consumed]);
        }
      } else {
        unmatchedZstdBlobs.push({ offset: idx, blob: zStream.combined });
      }
    } catch (err) {
      if (err instanceof RtrpError && err.code === 'ZIP_BOMB_DETECTED') {
        throw err;
      }
      // False-positive magic bytes or non-RTRP Zstd stream
    }
    zSearchPos = idx + Math.max(4, consumed);
  }

  const rawRtrpRanges: Array<readonly [number, number]> = [];
  let searchPos = 0;
  while (searchPos < buf.length) {
    const idx = buf.indexOf(RTRP_MAGIC_BYTES, searchPos);
    if (idx === -1) break;
    const coveringRange = coveredZstdRanges.find(([start, end]) => idx >= start && idx < end);
    if (coveringRange !== undefined) {
      searchPos = coveringRange[1];
      continue;
    }
    try {
      const frame = decodeRtrpFrame(rawBytes.subarray(idx), {
        allowTrailingBytes: true,
        strictPrivacyInvariant: false,
        verifyFzstd: true,
      });
      foundFrames.push({ frame, byteOffset: idx, byteLength: frame.frameByteLength });
      rawRtrpRanges.push([idx, idx + frame.frameByteLength]);
      decompressedBlobs.push(frame.rawPayload);
      if (frame.fzstdVerified) {
        fzstdVerified = true;
      }
      searchPos = idx + frame.frameByteLength;
    } catch (err) {
      if (err instanceof RtrpError && err.code === 'ZIP_BOMB_DETECTED') {
        throw err;
      }
      searchPos = idx + 1;
    }
  }

  // Preserve non-RTRP embedded Zstd blobs that did not sit inside a decoded raw RTRP frame
  for (const item of unmatchedZstdBlobs) {
    const insideRawRtrp = rawRtrpRanges.some(
      ([start, end]) => item.offset >= start && item.offset < end,
    );
    if (!insideRawRtrp) {
      decompressedBlobs.push(item.blob);
    }
  }

  // Stable-sort recovered frames by wire offset so mixed containers preserve document order
  if (foundFrames.length > 1) {
    foundFrames.sort((a, b) => a.byteOffset - b.byteOffset);
  }

  const sessionIds = [...new Set(foundFrames.map((f) => f.frame.header.sessionId))];
  return {
    format:
      foundFrames.length > 0
        ? foundViaEmbeddedZstd
          ? 'zstd-wrapped-rtrp'
          : 'rtrp-concat'
        : 'unknown',
    rawByteLength: rawBytes.byteLength,
    frames: foundFrames,
    sessionIds,
    decompressedBlobs,
    fzstdVerified,
  };
}

function scanSingleBufferForCanaries(
  layer: string,
  data: Uint8Array,
  canaries: readonly string[],
  leaks: CanaryLeak[],
): void {
  const haystack = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (const canary of canaries) {
    if (canary.length === 0) continue;
    const utf8 = Buffer.from(canary, 'utf8');
    const lowerStr = canary.toLowerCase();
    const b64FullStr = utf8.toString('base64');
    const b64TrimmedStr = b64FullStr.replace(/=+$/, '');

    const checks: Array<{ readonly encoding: CanaryLeak['encoding']; readonly needle: Buffer }> = [
      { encoding: 'utf8', needle: utf8 },
      { encoding: 'utf16le', needle: Buffer.from(canary, 'utf16le') },
      { encoding: 'base64', needle: Buffer.from(b64FullStr, 'utf8') },
      { encoding: 'url', needle: Buffer.from(encodeURIComponent(canary), 'utf8') },
      { encoding: 'hex', needle: Buffer.from(utf8.toString('hex'), 'utf8') },
    ];
    if (lowerStr !== canary) {
      checks.push({ encoding: 'utf8-lower', needle: Buffer.from(lowerStr, 'utf8') });
    }
    if (canary.length >= 6 && b64TrimmedStr.length !== b64FullStr.length) {
      checks.push({ encoding: 'base64-unpadded', needle: Buffer.from(b64TrimmedStr, 'utf8') });
    }

    for (const check of checks) {
      if (check.needle.length === 0) continue;
      const offset = haystack.indexOf(check.needle);
      if (offset !== -1) {
        leaks.push({
          canary,
          encoding: check.encoding,
          layer,
          byteOffset: offset,
        });
      }
    }
  }
}

function scanEmbeddedDecompressedForCanaries(
  layerPrefix: string,
  combined: Uint8Array,
  segments: readonly Uint8Array[],
  canaries: readonly string[],
  leaks: CanaryLeak[],
  maskedTextViolations: MaskedTextViolation[],
): number {
  let scanned = 0;
  scanSingleBufferForCanaries(layerPrefix, combined, canaries, leaks);
  scanned += 1;

  const tryDecodeInner = (blob: Uint8Array, tag: string): boolean => {
    if (startsWithBytes(blob, RPACK_MAGIC_BYTES)) {
      try {
        const parsed = parseRpackContainer(blob, {
          strictPrivacyInvariant: false,
          verifyFzstd: false,
        });
        for (let fIdx = 0; fIdx < parsed.frames.length; fIdx++) {
          const entry = parsed.frames[fIdx];
          if (entry !== undefined) {
            scanSingleBufferForCanaries(
              `${tag}:rpak[${fIdx}]`,
              entry.frame.rawPayload,
              canaries,
              leaks,
            );
            scanned += 1;
            for (const v of entry.frame.privacyViolations) {
              maskedTextViolations.push(v);
            }
          }
        }
        return true;
      } catch {
        // Corrupt embedded RPAK; fall through to scan inner RTRP frames
      }
    }

    if (startsWithBytes(blob, RTRP_MAGIC_BYTES)) {
      try {
        const inner = decodeRtrpStream(blob, {
          strictPrivacyInvariant: false,
          verifyFzstd: false,
        });
        for (let fIdx = 0; fIdx < inner.frames.length; fIdx++) {
          const entry = inner.frames[fIdx];
          if (entry !== undefined) {
            scanSingleBufferForCanaries(
              `${tag}:rtrp[${fIdx}]`,
              entry.frame.rawPayload,
              canaries,
              leaks,
            );
            scanned += 1;
            for (const v of entry.frame.privacyViolations) {
              maskedTextViolations.push(v);
            }
          }
        }
        return true;
      } catch {
        // Non-RTRP or mixed stream; fall through
      }
    }

    return false;
  };

  if (!tryDecodeInner(combined, layerPrefix) && segments.length > 1) {
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      if (seg !== undefined) {
        tryDecodeInner(seg, `${layerPrefix}:seg[${sIdx}]`);
      }
    }
  }

  return scanned;
}

export function scanBytesForCanaries(
  rawBytes: Uint8Array,
  canaries: readonly string[],
  opts: { readonly maxDecompressedBytes?: number } = {},
): CanaryScanResult {
  const maxDecompressed = opts.maxDecompressedBytes ?? 16 * 1024 * 1024;
  const leaks: CanaryLeak[] = [];
  const maskedTextViolations: MaskedTextViolation[] = [];
  const scannedRtrpOffsets = new Map<number, number>();
  let layersScanned = 0;

  // Layer 1: Raw wire bytes
  scanSingleBufferForCanaries('raw-wire', rawBytes, canaries, leaks);
  layersScanned += 1;

  // Layer 2: RTRP / .rpack decoded layers (covers "RPAK", raw RTRP concat, AND multi-frame Zstd .rpack!)
  try {
    const inspected = inspectRpackObject(rawBytes, { maxDecompressedBytes: maxDecompressed });
    for (let i = 0; i < inspected.decompressedBlobs.length; i++) {
      const blob = inspected.decompressedBlobs[i];
      if (blob !== undefined) {
        scanSingleBufferForCanaries(`decompressed-rtrp[${i}]`, blob, canaries, leaks);
        layersScanned += 1;
      }
    }
    for (const entry of inspected.frames) {
      if (startsWithBytes(rawBytes, RTRP_MAGIC_BYTES, entry.byteOffset)) {
        scannedRtrpOffsets.set(entry.byteOffset, entry.byteLength);
      }
      for (const violation of entry.frame.privacyViolations) {
        maskedTextViolations.push(violation);
      }
    }
  } catch {
    // Non-RTRP or corrupt outer blob (e.g., corrupted RPAK index_crc32); continue to Layer 3
  }

  // Layer 3: Any embedded RTRP frames, Zstd streams, or Gzip streams discovered anywhere in rawBytes
  const buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  // 3a. Embedded "RTRP" frames not already decoded in Layer 2 (e.g., inside corrupted "RPAK" with DeflateRaw)
  let rPos = 0;
  while (rPos < buf.length) {
    const idx = buf.indexOf(RTRP_MAGIC_BYTES, rPos);
    if (idx === -1) break;
    const alreadyLen = scannedRtrpOffsets.get(idx);
    if (alreadyLen !== undefined) {
      rPos = idx + Math.max(4, alreadyLen);
      continue;
    }
    let consumed = 0;
    try {
      const frame = decodeRtrpFrame(rawBytes.subarray(idx), {
        allowTrailingBytes: true,
        strictPrivacyInvariant: false,
        verifyFzstd: false,
        maxUncompressedLen: maxDecompressed,
      });
      consumed = frame.frameByteLength;
      scanSingleBufferForCanaries(`embedded-rtrp@${idx}`, frame.rawPayload, canaries, leaks);
      layersScanned += 1;
      for (const v of frame.privacyViolations) {
        maskedTextViolations.push(v);
      }
    } catch {
      // False-positive magic or corrupt RTRP frame (Zstd/Gzip scans below still inspect compressed bodies)
    }
    rPos = idx + Math.max(4, consumed);
  }

  // 3b. Embedded Zstd streams (tolerating trailing non-Zstd bytes such as RTRP CRC-32 or container footers)
  let zPos = 0;
  while (zPos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC_BYTES, zPos);
    if (idx === -1) break;
    let consumed = 0;
    try {
      const zRes = decompressZstdStreamBounded(rawBytes.subarray(idx), maxDecompressed, false, true);
      consumed = zRes.bytesConsumed;
      layersScanned += scanEmbeddedDecompressedForCanaries(
        `embedded-zstd@${idx}`,
        zRes.combined,
        zRes.segments,
        canaries,
        leaks,
        maskedTextViolations,
      );
    } catch {
      // False-positive magic occurrence or zip bomb bounded cleanly
    }
    zPos = idx + Math.max(4, consumed);
  }

  // 3c. Embedded Gzip members (RFC 1952 header + inflateRawSync so trailing non-gzip bytes like RTRP CRC-32 still scan)
  let gPos = 0;
  while (gPos < buf.length) {
    const idx = buf.indexOf(GZIP_MAGIC_BYTES, gPos);
    if (idx === -1) break;
    let consumed = 0;
    try {
      const gRes = decompressEmbeddedGzipBounded(rawBytes.subarray(idx), maxDecompressed);
      consumed = gRes.bytesConsumed;
      layersScanned += scanEmbeddedDecompressedForCanaries(
        `embedded-gzip@${idx}`,
        gRes.combined,
        gRes.segments,
        canaries,
        leaks,
        maskedTextViolations,
      );
    } catch {
      // False-positive magic occurrence or zip bomb bounded cleanly
    }
    gPos = idx + Math.max(2, consumed);
  }

  return {
    clean: leaks.length === 0 && maskedTextViolations.length === 0,
    leaks,
    maskedTextViolations,
    layersScanned,
  };
}

export function assertPasswordLengthInvariance(
  shortFrame: Uint8Array,
  longFrame: Uint8Array,
  secrets: readonly string[],
): void {
  const shortScan = scanBytesForCanaries(shortFrame, secrets);
  if (!shortScan.clean) {
    throw new RtrpError(
      'FORBIDDEN_MASKED_TEXT',
      `Short password frame leaked secrets or violated masked+text invariant (${shortScan.leaks.length} leaks, ${shortScan.maskedTextViolations.length} violations)`,
    );
  }
  const longScan = scanBytesForCanaries(longFrame, secrets);
  if (!longScan.clean) {
    throw new RtrpError(
      'FORBIDDEN_MASKED_TEXT',
      `Long password frame leaked secrets or violated masked+text invariant (${longScan.leaks.length} leaks, ${longScan.maskedTextViolations.length} violations)`,
    );
  }

  const shortDecoded = decodeRtrpFrame(shortFrame, { strictPrivacyInvariant: true });
  const longDecoded = decodeRtrpFrame(longFrame, { strictPrivacyInvariant: true });

  for (const decoded of [shortDecoded, longDecoded]) {
    for (const rec of decoded.mobileRecords ?? []) {
      const nodes: WireframeNode[] = [];
      if (rec.kind === 'Keyframe') {
        for (const win of rec.windows) {
          nodes.push(...win.nodes);
        }
      } else if (rec.kind === 'DeltaFrame') {
        nodes.push(...rec.addedNodes);
      }

      for (const node of nodes) {
        if (node.kind === WireframeNodeKind.Input) {
          const isMasked = (node.flags & WireframeNodeFlag.Masked) !== 0;
          const hasText = (node.flags & WireframeNodeFlag.HasText) !== 0;
          if (!isMasked || hasText || node.textSid !== undefined) {
            throw new RtrpError(
              'FORBIDDEN_MASKED_TEXT',
              `Input node ${node.nodeId} failed masking invariance (masked=${String(isMasked)}, hasText=${String(hasText)}, textSid=${String(node.textSid)})`,
            );
          }
        }
      }
    }
  }

  if (shortDecoded.header.uncompressedLen !== longDecoded.header.uncompressedLen) {
    throw new RtrpError(
      'FORBIDDEN_MASKED_TEXT',
      `Password-length side-channel detected: uncompressed_len differed (${shortDecoded.header.uncompressedLen} vs ${longDecoded.header.uncompressedLen})`,
    );
  }
  if (shortFrame.byteLength !== longFrame.byteLength) {
    throw new RtrpError(
      'FORBIDDEN_MASKED_TEXT',
      `Password-length side-channel detected: wire byte lengths differed (${shortFrame.byteLength} vs ${longFrame.byteLength})`,
    );
  }
}
