/*
 * Contract — Mobile RTRP Canvas Draw-Plan Compiler, Privacy Redaction, Hit Testing & 2D Renderer
 *
 * Owns:
 *   - src/replay/mobile-canvas.ts
 *   - src/replay/canvas-renderer.ts
 *
 * Laws verified:
 *   1. mobile-canvas-plan-privacy-and-renderer:
 *      - All 11 KnownMaskReason values resolve to exact metadata + safe fallback for unknown_* / undefined.
 *      - fitViewportToCanvas preserves aspect ratio and guards non-finite/non-positive dimensions.
 *      - decodeTextStyleFlags decodes align + bold/italic/underline/strikethrough per RTRP spec.
 *      - buildMobileCanvasDrawPlan matches an independent full draw-plan reference (including
 *        FLAG_SECURE zero-node/zero-tile redaction, masked-node zero-text enforcement, scroll
 *        thumbs, explicit mask regions, touch ripples/swipes, and soft-keyboard projection).
 *      - renderDrawPlanTo2dContext emits the exact 2D command log (styles, geometry, hatching,
 *        touches, keyboard, tiles) with balanced save/restore and zero fillText on masked/secure content.
 *   2. mobile-canvas-hit-test-occlusion:
 *      - hitTestMobileCanvas returns the exact topmost mask overlay and topmost visible unoccluded
 *        node at (canvasX, canvasY), including rect edge inclusivity, zero-size rejection, and
 *        dialog/backdrop/FLAG_SECURE occlusion.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import type {
  ActiveDirtyTile,
  ActiveTouchPoint,
  KnownMaskReason,
  MaskBox,
  MaskReason,
  ReconstructedState,
  ResolvedWindowSnapshot,
  ResolvedWireframeNode,
  ViewportState,
} from '@ratata/replay-protocol'
import { renderDrawPlanTo2dContext } from '../src/replay/canvas-renderer.js'
import type { Canvas2DLike } from '../src/replay/canvas-renderer.js'
import {
  MASK_REASON_METADATA,
  buildMobileCanvasDrawPlan,
  decodeTextStyleFlags,
  fitViewportToCanvas,
  getMaskReasonMetadata,
  hitTestMobileCanvas,
} from '../src/replay/mobile-canvas.js'
import type { MobileCanvasDrawPlan } from '../src/replay/mobile-canvas.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

const ALL_KNOWN_MASK_REASONS: readonly KnownMaskReason[] = [
  'unspecified',
  'password_input',
  'sensitive_input',
  'text_input_default',
  'explicit_mask',
  'flag_secure',
  'web_view_or_media',
  'all_text_policy',
  'all_images_policy',
  'pii_scrubber',
  'fail_closed_error',
]

function refRgbaCss(rgba: number): string {
  const u = rgba >>> 0
  const r = (u >>> 24) & 0xff
  const g = (u >>> 16) & 0xff
  const b = (u >>> 8) & 0xff
  const a = Math.round(((u & 0xff) / 255) * 1000) / 1000
  return `rgba(${r}, ${g}, ${b}, ${a})`
}

function refMaskMeta(reason: MaskReason | undefined): { label: string; tooltip: string } {
  const table: Record<KnownMaskReason, { label: string; tooltip: string }> = {
    password_input: {
      label: 'Password Input',
      tooltip: 'Masked automatically on-device because the field is a password input.',
    },
    sensitive_input: {
      label: 'Sensitive Input',
      tooltip: 'Masked automatically on-device for sensitive input (email, phone, payment, OTP).',
    },
    text_input_default: {
      label: 'Text Input',
      tooltip: 'Masked by default privacy policy for all text input fields.',
    },
    explicit_mask: {
      label: 'Explicit Mask',
      tooltip: 'Explicitly masked by application privacy component or view tag.',
    },
    flag_secure: {
      label: 'FLAG_SECURE Window',
      tooltip: 'Entire window redacted because OS FLAG_SECURE / screen-capture protection is active.',
    },
    web_view_or_media: {
      label: 'WebView / Media',
      tooltip: 'Masked because embedded WebView or protected media surface content is opaque.',
    },
    all_text_policy: {
      label: 'All-Text Policy',
      tooltip: 'Masked by strict session policy redacting all visible text.',
    },
    all_images_policy: {
      label: 'All-Images Policy',
      tooltip: 'Masked by strict session policy redacting all images.',
    },
    pii_scrubber: {
      label: 'PII Scrubber',
      tooltip: 'Masked on-device by the PII pattern scrubber.',
    },
    fail_closed_error: {
      label: 'Fail-Closed Guard',
      tooltip: 'Redacted fail-closed after an on-device capture or privacy inspection error.',
    },
    unspecified: {
      label: 'Privacy Mask',
      tooltip: 'Masked on-device by Ratata privacy redaction.',
    },
  }
  if (reason !== undefined && Object.prototype.hasOwnProperty.call(table, reason)) {
    return table[reason as KnownMaskReason]
  }
  return {
    label: reason ?? 'Privacy Mask',
    tooltip:
      reason !== undefined
        ? `Masked on-device with protocol reason '${reason}'.`
        : table.unspecified.tooltip,
  }
}

interface CanvasHistory {
  readonly preset:
    | 'generated'
    | 'flag-secure-zero-nodes-and-occludes-hit'
    | 'masked-node-dialog-tiles-touches-keyboard'
    | 'omitted-options-and-edge-dims'
    | 'zero-canvas-width-edge'
    | 'zero-viewport-width-edge'
    | 'zero-viewport-height-edge'
    | 'non-clickable-scroll-no-offset-and-all-aligns'
    | 'dos-giant-mask-and-subtree-privacy'
    | 'non-finite-touches-and-kb-edge'
    | 'valid-canvas-omitted-options-and-missing-tiles'
    | 'infinite-touch-window-edge'
  readonly canvasW: number
  readonly canvasH: number
  readonly paddingPx: number | undefined
  readonly touchWindowMs: number | undefined
  readonly omitPlanOpts: boolean
  readonly omitTileImages: boolean
  readonly styleByte: number
  readonly reasonProbe: MaskReason | undefined
  readonly vpW: number
  readonly vpH: number
  readonly kbVisible: boolean
  readonly kbHDp: number
  readonly topWindowKind: 'none' | 'secure' | 'dialog_dim' | 'dialog_plain'
  readonly nodeKind: 'container' | 'button' | 'input' | 'modal' | 'scroll'
  readonly nodeMasked: boolean
  readonly nodeClipped: boolean
  readonly nodeVisible: boolean
  readonly nodeClickable: boolean
  readonly nodeHasText: boolean
  readonly nodeHasScroll: boolean
  readonly nodeHasBorder: boolean
  readonly nodeHasBg: boolean
  readonly nodeHasFg: boolean
  readonly nodeFocused: boolean
  readonly nodeChecked: boolean
  readonly nodeDisabled: boolean
  readonly hasExplicitMask: boolean
  readonly hasTile: boolean
  readonly touchKind: 'none' | 'tap' | 'long_press' | 'swipe'
  readonly provideTileImage: boolean
}

interface CanvasScenario {
  readonly canvasW: number
  readonly canvasH: number
  readonly paddingPx: number | undefined
  readonly touchWindowMs: number | undefined
  readonly omitPlanOpts: boolean
  readonly omitTileImages: boolean
  readonly styleByte: number
  readonly reasonProbe: MaskReason | undefined
  readonly state: ReconstructedState
  readonly selectedNodeId: number | undefined
  readonly hoveredMaskIndex: number | undefined
  readonly provideTileImage: boolean
}

function makeBaseViewport(overrides?: Partial<ViewportState>): ViewportState {
  return {
    wDp: 400,
    hDp: 800,
    densityX100: 200,
    orientation: 'portrait',
    kbVisible: false,
    kbHDp: 0,
    safeTop: 24,
    safeBottom: 16,
    ...overrides,
  }
}

function makeNode(
  overrides: Partial<ResolvedWireframeNode> & { readonly nodeId: number },
): ResolvedWireframeNode {
  return {
    parentId: 0,
    kind: 'button',
    visible: true,
    masked: false,
    clipped: false,
    clickable: true,
    focused: false,
    checked: false,
    disabled: false,
    x: 20,
    y: 40,
    w: 160,
    h: 50,
    ...overrides,
  }
}

function makeWindow(
  overrides: Partial<ResolvedWindowSnapshot> & { readonly winId: number },
): ResolvedWindowSnapshot {
  return {
    winFlags: 0,
    isDialog: false,
    isSecure: false,
    hasDimBackdrop: false,
    isFocused: true,
    x: 0,
    y: 0,
    w: 400,
    h: 800,
    dimAlpha: 0,
    nodes: [],
    ...overrides,
  }
}

function makeState(overrides?: Partial<ReconstructedState>): ReconstructedState {
  return {
    tsMs: 5000,
    keyframeIndex: 0,
    appliedEntryIndex: 1,
    sessionMeta: null,
    viewport: makeBaseViewport(),
    windows: [makeWindow({ winId: 1 })],
    maskRegions: {},
    dirtyTiles: {},
    activeTouches: [],
    currentRoute: '/home',
    prevRoute: null,
    lifecycleState: 'foreground',
    totalDroppedFrames: 0,
    ...overrides,
  }
}

const canvasHistoryArb: fc.Arbitrary<CanvasHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'flag-secure-zero-nodes-and-occludes-hit',
    'masked-node-dialog-tiles-touches-keyboard',
    'omitted-options-and-edge-dims',
    'zero-canvas-width-edge',
    'zero-viewport-width-edge',
    'zero-viewport-height-edge',
    'non-clickable-scroll-no-offset-and-all-aligns',
    'dos-giant-mask-and-subtree-privacy',
    'non-finite-touches-and-kb-edge',
    'valid-canvas-omitted-options-and-missing-tiles',
    'infinite-touch-window-edge',
  ),
  canvasW: fc.constantFrom(0, -10, 424, 800, Number.NaN, Number.POSITIVE_INFINITY),
  canvasH: fc.constantFrom(0, -5, 600, 824, Number.NaN, Number.POSITIVE_INFINITY),
  paddingPx: fc.constantFrom(undefined, -5, 0, 12, 500, Number.NaN),
  touchWindowMs: fc.constantFrom(undefined, -1, 0, 600, 1000, Number.NaN, Number.POSITIVE_INFINITY),
  omitPlanOpts: fc.boolean(),
  omitTileImages: fc.boolean(),
  styleByte: fc.oneof(fc.integer({ min: 0, max: 63 }), fc.constant(Number.NaN)),
  reasonProbe: fc.oneof(
    fc.constant(undefined),
    fc.constantFrom(...ALL_KNOWN_MASK_REASONS),
    fc.constantFrom(
      'unknown_99' as MaskReason,
      'toString' as MaskReason,
      'constructor' as MaskReason,
    ),
  ),
  vpW: fc.constantFrom(0, -10, 400, 390, Number.NaN, Number.POSITIVE_INFINITY),
  vpH: fc.constantFrom(0, -10, 800, 844, Number.NaN, Number.POSITIVE_INFINITY),
  kbVisible: fc.boolean(),
  kbHDp: fc.constantFrom(0, -10, 260, 1200, Number.NaN, Number.POSITIVE_INFINITY),
  topWindowKind: fc.constantFrom('none', 'secure', 'dialog_dim', 'dialog_plain'),
  nodeKind: fc.constantFrom('container', 'button', 'input', 'modal', 'scroll'),
  nodeMasked: fc.boolean(),
  nodeClipped: fc.boolean(),
  nodeVisible: fc.boolean(),
  nodeClickable: fc.boolean(),
  nodeHasText: fc.boolean(),
  nodeHasScroll: fc.boolean(),
  nodeHasBorder: fc.boolean(),
  nodeHasBg: fc.boolean(),
  nodeHasFg: fc.boolean(),
  nodeFocused: fc.boolean(),
  nodeChecked: fc.boolean(),
  nodeDisabled: fc.boolean(),
  hasExplicitMask: fc.boolean(),
  hasTile: fc.boolean(),
  touchKind: fc.constantFrom('none', 'tap', 'long_press', 'swipe'),
  provideTileImage: fc.boolean(),
})

function resolveCanvasScenario(r: CanvasHistory): CanvasScenario {
  if (r.preset === 'flag-secure-zero-nodes-and-occludes-hit') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: 600,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0b00111111,
      reasonProbe: 'flag_secure',
      state: makeState({
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 1,
                x: 10,
                y: 10,
                w: 200,
                h: 100,
                text: { value: 'UNDERLYING', fontSp: 14, style: 0 },
              }),
            ],
          }),
          makeWindow({
            winId: 2,
            isSecure: true,
            hasDimBackdrop: true,
            dimAlpha: 200,
            nodes: [
              makeNode({
                nodeId: 2,
                x: 10,
                y: 10,
                w: 200,
                h: 100,
                text: { value: 'BANK_PIN_1234', fontSp: 16, style: 4 },
              }),
            ],
          }),
        ],
      }),
      selectedNodeId: 1,
      hoveredMaskIndex: 0,
      provideTileImage: false,
    }
  }

  if (r.preset === 'masked-node-dialog-tiles-touches-keyboard') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: 600,
      omitPlanOpts: false,
      omitTileImages: false,
      styleByte: 0b00001110, // align=end(2) + bold(4) + italic(8)
      reasonProbe: 'unknown_77' as MaskReason,
      state: makeState({
        viewport: makeBaseViewport({ kbVisible: true, kbHDp: 240 }),
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 10,
                kind: 'input',
                masked: true,
                maskReason: 'password_input',
                focused: true,
                checked: true,
                disabled: true,
                x: 20,
                y: 20,
                w: 180,
                h: 48,
                bgRgba: 0x0f172aff,
                fgRgba: 0xffffffff,
                border: { rgba: 0x38bdf8ff, width_dp: 2 },
                text: { value: 'MY_PASSWORD_SECRET', fontSp: 14, style: 2 },
              }),
              makeNode({
                nodeId: 11,
                kind: 'scroll',
                clickable: false,
                x: 20,
                y: 90,
                w: 200,
                h: 150,
                scroll: { x: 0, y: 150 },
                scrollViewportH: 150,
                scrollContentH: 600,
                text: { value: 'Visible Title', fontSp: 15, style: 13 }, // align=center(1)+bold(4)+italic(8)
              }),
              makeNode({
                nodeId: 12,
                visible: false,
                x: 20,
                y: 300,
                w: 100,
                h: 40,
              }),
              makeNode({
                nodeId: 13,
                masked: true, // masked WITHOUT maskReason -> falls back to 'unspecified'!
                x: 220,
                y: 90,
                w: 0,
                h: 40, // w===0, h>0 -> tests w>0 in drawHatchedMask!
              }),
              makeNode({
                nodeId: 14,
                masked: true,
                maskReason: 'explicit_mask',
                x: 220,
                y: 140,
                w: 60,
                h: 0, // w>0, h===0 -> tests h>0 in drawHatchedMask!
              }),
            ],
          }),
          makeWindow({
            winId: 2,
            isDialog: true,
            hasDimBackdrop: true,
            dimAlpha: 128,
            x: 60,
            y: 260,
            w: 280,
            h: 160,
            nodes: [
              makeNode({
                nodeId: 20,
                kind: 'modal',
                x: 20,
                y: 20,
                w: 120,
                h: 44,
                text: { value: 'Dialog OK', fontSp: 14, style: 3 }, // align=justify
              }),
              makeNode({
                nodeId: 21,
                kind: 'container',
                clickable: false,
                x: 150,
                y: 20,
                w: 100,
                h: 44,
                text: { value: 'Right', fontSp: 12, style: 2 }, // align=end
              }),
            ],
          }),
        ],
        maskRegions: {
          1: [{ x: 250, y: 20, w: 100, h: 40, reason: 'pii_scrubber' }],
        },
        dirtyTiles: {
          1: [
            {
              fmt: 'png',
              scaleX100: 100,
              x: 0,
              y: 0,
              w: 100,
              h: 100,
              data: new Uint8Array([9, 8, 7]),
            },
          ],
        },
        activeTouches: [
          {
            tsMs: 4950,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'long_press',
            pointerId: 1,
            xDp: 100,
            yDp: 100,
            targetNodeId: 11,
            ageMs: 100,
            opacity: 0.9,
          },
          {
            tsMs: 4980,
            chunkSeq: 0,
            recordIndex: 2,
            phase: 'swipe',
            pointerId: 2,
            xDp: 50,
            yDp: 200,
            swipe: { end_x_dp: 250, end_y_dp: 200, direction: 'right' },
            targetNodeId: 11,
            ageMs: 50,
            opacity: 0.95,
          },
        ],
      }),
      selectedNodeId: 11,
      hoveredMaskIndex: 0,
      provideTileImage: true,
    }
  }

  if (r.preset === 'omitted-options-and-edge-dims') {
    return {
      canvasW: 400,
      canvasH: 0,
      paddingPx: undefined,
      touchWindowMs: undefined,
      omitPlanOpts: true,
      omitTileImages: true,
      styleByte: Number.NaN,
      reasonProbe: undefined,
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800, kbVisible: true, kbHDp: 200 }),
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 30,
                kind: 'button',
                x: 10,
                y: 10,
                w: 80,
                h: 30,
                scrollViewportH: 100,
                scrollContentH: 100, // equal -> no scroll thumb!
                text: { value: 'ZeroScale', fontSp: 14, style: 0 },
              }),
            ],
          }),
        ],
      }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'zero-canvas-width-edge') {
    return {
      canvasW: 0,
      canvasH: 600,
      paddingPx: 12,
      touchWindowMs: 600,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: undefined,
      state: makeState({ viewport: makeBaseViewport({ wDp: 400, hDp: 800 }) }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'zero-viewport-width-edge') {
    return {
      canvasW: 400,
      canvasH: 800,
      paddingPx: 12,
      touchWindowMs: 600,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: undefined,
      state: makeState({ viewport: makeBaseViewport({ wDp: 0, hDp: 800 }) }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'zero-viewport-height-edge') {
    return {
      canvasW: 400,
      canvasH: 800,
      paddingPx: 12,
      touchWindowMs: 600,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: undefined,
      state: makeState({ viewport: makeBaseViewport({ wDp: 400, hDp: 0 }) }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'non-clickable-scroll-no-offset-and-all-aligns') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: 500,
      omitPlanOpts: false,
      omitTileImages: false,
      styleByte: 0,
      reasonProbe: 'unspecified',
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800 }),
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 40,
                kind: 'scroll',
                clickable: false,
                x: 10,
                y: 10,
                w: 100,
                h: 80,
                scrollViewportH: 80,
                scrollContentH: 320, // scroll undefined -> uses 0!
                text: { value: 'Start', fontSp: 14, style: 0 },
              }),
              makeNode({
                nodeId: 41,
                kind: 'container',
                clickable: false,
                x: 120,
                y: 10,
                w: 100,
                h: 0, // h===0 with scrollViewportH/scrollContentH -> tests boundsPx.h > 0!
                scrollViewportH: 80,
                scrollContentH: 320,
                text: { value: 'NoH', fontSp: 14, style: 0 },
              }),
              makeNode({
                nodeId: 42,
                kind: 'button',
                clickable: true,
                x: 10,
                y: 120,
                w: 0, // w===0 -> no text drawn!
                h: 40,
                scrollViewportH: 0, // scrollViewportH===0 -> tests scrollViewportH > 0!
                scrollContentH: 200,
                text: { value: 'NoW', fontSp: 14, style: 0 },
              }),
            ],
          }),
        ],
        dirtyTiles: {
          1: [
            {
              fmt: 'png',
              scaleX100: 100,
              x: 0,
              y: 0,
              w: 60,
              h: 60,
              data: new Uint8Array([1, 2]),
            },
          ],
        },
        activeTouches: [
          {
            tsMs: 4990,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'tap',
            pointerId: 3,
            xDp: 50,
            yDp: 50,
            targetNodeId: 40,
            ageMs: 250,
            opacity: 0.5,
          },
        ],
      }),
      selectedNodeId: 40,
      hoveredMaskIndex: 99,
      provideTileImage: false,
    }
  }

  if (r.preset === 'dos-giant-mask-and-subtree-privacy') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: -1,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: 'toString' as MaskReason,
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800 }),
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              // Root sentinel nodeId:0 masked must NOT mask unrelated parentId:0 nodes
              makeNode({
                nodeId: 0,
                parentId: 0,
                masked: true,
                maskReason: 'explicit_mask',
                x: 0,
                y: 0,
                w: 10,
                h: 10,
              }),
              makeNode({
                nodeId: 303,
                parentId: 0,
                masked: false,
                x: 20,
                y: 10,
                w: 80,
                h: 20,
                text: { value: 'ROOT_VISIBLE_OK', fontSp: 12, style: 0 },
              }),
              // Direct masked parent -> unmasked child (must strip child text & inherit reason)
              makeNode({
                nodeId: 100,
                parentId: 0,
                masked: true,
                maskReason: 'explicit_mask',
                x: 10,
                y: 40,
                w: 200,
                h: 100,
              }),
              makeNode({
                nodeId: 101,
                parentId: 100,
                masked: false,
                x: 20,
                y: 50,
                w: 160,
                h: 30,
                text: { value: 'SUBTREE_SECRET_LEAK', fontSp: 14, style: 0 },
              }),
              // Grandparent reason -> masked parent (no reason) -> unmasked grandchild
              makeNode({
                nodeId: 200,
                parentId: 0,
                masked: true,
                maskReason: 'pii_scrubber',
                x: 10,
                y: 160,
                w: 200,
                h: 100,
              }),
              makeNode({
                nodeId: 201,
                parentId: 200,
                masked: true,
                x: 15,
                y: 165,
                w: 190,
                h: 90,
              }),
              makeNode({
                nodeId: 202,
                parentId: 201,
                masked: false,
                x: 20,
                y: 170,
                w: 160,
                h: 30,
                text: { value: 'GRANDCHILD_SECRET', fontSp: 14, style: 0 },
              }),
              // Child with own maskReason preserves own maskReason over ancestor
              makeNode({
                nodeId: 203,
                parentId: 200,
                masked: true,
                maskReason: 'password_input',
                x: 20,
                y: 210,
                w: 160,
                h: 30,
                text: { value: 'OWN_REASON_SECRET', fontSp: 14, style: 0 },
              }),
              // Cycle 300 <-> 301 must terminate cleanly
              makeNode({
                nodeId: 300,
                parentId: 301,
                masked: false,
                x: 240,
                y: 40,
                w: 60,
                h: 30,
                text: { value: 'CYCLE_OK', fontSp: 12, style: 0 },
              }),
              makeNode({
                nodeId: 301,
                parentId: 300,
                masked: false,
                x: 240,
                y: 80,
                w: 60,
                h: 30,
              }),
              // Lollipop entry 305 -> 300 <-> 301 requires visited.add(curParentId)
              makeNode({
                nodeId: 305,
                parentId: 300,
                masked: false,
                x: 240,
                y: 160,
                w: 60,
                h: 30,
              }),
              // Dangling parentId: 9999 must terminate cleanly
              makeNode({
                nodeId: 302,
                parentId: 9999,
                masked: false,
                x: 240,
                y: 120,
                w: 60,
                h: 30,
              }),
              // Masked cycle WITHOUT any maskReason (400 -> 401 -> 400) + lollipop 402 -> 400
              makeNode({
                nodeId: 400,
                parentId: 401,
                masked: false,
                x: 240,
                y: 200,
                w: 40,
                h: 20,
                text: { value: 'MASKED_CYCLE_NO_REASON_SECRET', fontSp: 12, style: 0 },
              }),
              makeNode({
                nodeId: 401,
                parentId: 400,
                masked: true,
                x: 240,
                y: 225,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 402,
                parentId: 400,
                masked: false,
                x: 240,
                y: 250,
                w: 40,
                h: 20,
              }),
              // Masked 4-cycle with 2 distinct reasons + spurious reason on unmasked node + lollipop
              makeNode({
                nodeId: 500,
                parentId: 501,
                masked: false,
                maskReason: 'password_input',
                x: 310,
                y: 40,
                w: 40,
                h: 20,
                text: { value: 'MULTI_REASON_CYCLE_SECRET', fontSp: 12, style: 0 },
              }),
              makeNode({
                nodeId: 501,
                parentId: 502,
                masked: true,
                maskReason: 'explicit_mask',
                x: 310,
                y: 65,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 502,
                parentId: 503,
                masked: true,
                x: 310,
                y: 90,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 503,
                parentId: 500,
                masked: true,
                maskReason: 'pii_scrubber',
                x: 310,
                y: 115,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 504,
                parentId: 500,
                masked: false,
                x: 310,
                y: 140,
                w: 40,
                h: 20,
              }),
              // Stem-first masked lollipop (510 -> 511 -> 512 -> 511): cycleStart === 1 > 0
              makeNode({
                nodeId: 510,
                parentId: 511,
                masked: false,
                x: 310,
                y: 165,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 511,
                parentId: 512,
                masked: false,
                x: 310,
                y: 190,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 512,
                parentId: 511,
                masked: true,
                maskReason: 'sensitive_input',
                x: 310,
                y: 215,
                w: 40,
                h: 20,
              }),
              // Masked stem keeping own reason over masked cycle (515 -> 516 <-> 517)
              makeNode({
                nodeId: 515,
                parentId: 516,
                masked: true,
                maskReason: 'password_input',
                x: 310,
                y: 240,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 516,
                parentId: 517,
                masked: false,
                x: 310,
                y: 265,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 517,
                parentId: 516,
                masked: true,
                maskReason: 'pii_scrubber',
                x: 310,
                y: 290,
                w: 40,
                h: 20,
              }),
              // Self-loop masked node
              makeNode({
                nodeId: 520,
                parentId: 520,
                masked: true,
                maskReason: 'fail_closed_error',
                x: 310,
                y: 315,
                w: 40,
                h: 20,
              }),
              // Reverse-order chain (child before parent -> exercises direct cache hits)
              makeNode({
                nodeId: 602,
                parentId: 601,
                masked: false,
                x: 240,
                y: 280,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 601,
                parentId: 600,
                masked: false,
                x: 240,
                y: 305,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 600,
                parentId: 0,
                masked: true,
                maskReason: 'all_text_policy',
                x: 240,
                y: 330,
                w: 40,
                h: 20,
              }),
              // Cycle where FIRST node is masked with reason (700 -> 701 -> 702 -> 700)
              makeNode({
                nodeId: 700,
                parentId: 701,
                masked: true,
                maskReason: 'explicit_mask',
                x: 10,
                y: 340,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 701,
                parentId: 702,
                masked: false,
                x: 60,
                y: 340,
                w: 40,
                h: 20,
                text: { value: 'WRAP_CYCLE_SECRET', fontSp: 12, style: 0 },
              }),
              makeNode({
                nodeId: 702,
                parentId: 700,
                masked: true,
                x: 110,
                y: 340,
                w: 40,
                h: 20,
              }),
              // Cycle where FIRST node is masked WITHOUT reason followed by reasoned node (710 -> 711 -> 712 -> 710)
              makeNode({
                nodeId: 710,
                parentId: 711,
                masked: true,
                x: 10,
                y: 370,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 711,
                parentId: 712,
                masked: true,
                maskReason: 'pii_scrubber',
                x: 60,
                y: 370,
                w: 40,
                h: 20,
              }),
              makeNode({
                nodeId: 712,
                parentId: 710,
                masked: false,
                x: 110,
                y: 370,
                w: 40,
                h: 20,
              }),
            ],
          }),
        ],
        maskRegions: {
          1: [
            // Giant 10M x 10M DoS box clipped cleanly to 424x824 canvas
            { x: 0, y: 0, w: 10_000_000, h: 10_000_000, reason: 'explicit_mask' },
            // Completely off-screen boxes -> 0 hatch lines
            { x: -300, y: 0, w: 100, h: 100, reason: 'explicit_mask' },
            { x: 600, y: 0, w: 100, h: 100, reason: 'explicit_mask' },
            { x: 0, y: 900, w: 100, h: 100, reason: 'explicit_mask' },
          ],
        },
        activeTouches: [
          {
            tsMs: 4990,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'tap',
            pointerId: 9,
            xDp: 60,
            yDp: 60,
            targetNodeId: 303,
            ageMs: 250,
            opacity: 0.5,
          },
        ],
      }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'non-finite-touches-and-kb-edge') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: 0,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: 'constructor' as MaskReason,
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800, kbVisible: true, kbHDp: Number.POSITIVE_INFINITY }),
        windows: [makeWindow({ winId: 1 })],
        activeTouches: [
          {
            tsMs: 4950,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'tap',
            pointerId: 1,
            xDp: Number.NaN,
            yDp: 100,
            targetNodeId: 1,
            ageMs: 100,
            opacity: 0.8,
          },
          {
            tsMs: 4950,
            chunkSeq: 0,
            recordIndex: 2,
            phase: 'tap',
            pointerId: 2,
            xDp: 100,
            yDp: Number.POSITIVE_INFINITY,
            targetNodeId: 1,
            ageMs: 100,
            opacity: 0.8,
          },
          {
            tsMs: 4950,
            chunkSeq: 0,
            recordIndex: 3,
            phase: 'swipe',
            pointerId: 3,
            xDp: 100,
            yDp: 200,
            swipe: { end_x_dp: Number.NaN, end_y_dp: 200, direction: 'right' },
            targetNodeId: 1,
            ageMs: Number.NaN,
            opacity: Number.NaN,
          },
          {
            tsMs: 4950,
            chunkSeq: 0,
            recordIndex: 4,
            phase: 'swipe',
            pointerId: 4,
            xDp: 100,
            yDp: 250,
            swipe: { end_x_dp: 200, end_y_dp: Number.POSITIVE_INFINITY, direction: 'down' },
            targetNodeId: 1,
            ageMs: 100,
            opacity: 0.5,
          },
        ],
      }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'valid-canvas-omitted-options-and-missing-tiles') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: undefined,
      touchWindowMs: undefined,
      omitPlanOpts: true,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: undefined,
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800, kbVisible: true, kbHDp: 0 }),
        windows: [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 60,
                kind: 'button',
                x: 20,
                y: 20,
                w: 120,
                h: 40,
                radiusDp: 8,
                opacity: 128,
                scrollViewportH: 100,
                scrollContentH: 100,
                text: { value: 'Styled', fontSp: 14, style: 0 },
              }),
              makeNode({
                nodeId: 61,
                kind: 'input',
                masked: true,
                maskReason: 'password_input',
                x: 20,
                y: 80,
                w: 120,
                h: 40,
              }),
            ],
          }),
        ],
        dirtyTiles: {
          1: [
            {
              fmt: 'webp',
              scaleX100: 100,
              x: 0,
              y: 0,
              w: 80,
              h: 80,
              data: new Uint8Array([4, 5]),
            },
          ],
        },
        activeTouches: [
          {
            tsMs: 4990,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'tap',
            pointerId: 5,
            xDp: 80,
            yDp: 80,
            targetNodeId: 60,
            ageMs: 300,
            opacity: 0.6,
          },
        ],
      }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  if (r.preset === 'infinite-touch-window-edge') {
    return {
      canvasW: 424,
      canvasH: 824,
      paddingPx: 12,
      touchWindowMs: Number.POSITIVE_INFINITY,
      omitPlanOpts: false,
      omitTileImages: true,
      styleByte: 0,
      reasonProbe: undefined,
      state: makeState({
        viewport: makeBaseViewport({ wDp: 400, hDp: 800 }),
        windows: [makeWindow({ winId: 1 })],
        activeTouches: [
          {
            tsMs: 4990,
            chunkSeq: 0,
            recordIndex: 1,
            phase: 'tap',
            pointerId: 7,
            xDp: 90,
            yDp: 90,
            targetNodeId: 1,
            ageMs: 300,
            opacity: 0.8,
          },
        ],
      }),
      selectedNodeId: undefined,
      hoveredMaskIndex: undefined,
      provideTileImage: false,
    }
  }

  const baseNode = makeNode({
    nodeId: 101,
    kind: r.nodeKind,
    visible: r.nodeVisible,
    masked: r.nodeMasked,
    clipped: r.nodeClipped,
    clickable: r.nodeClickable,
    focused: r.nodeFocused,
    checked: r.nodeChecked,
    disabled: r.nodeDisabled,
    x: 40,
    y: 60,
    w: 200,
    h: 120,
    ...(r.nodeHasBg ? { bgRgba: 0x112233ff } : {}),
    ...(r.nodeHasFg ? { fgRgba: 0xeeeeeeff } : {}),
    ...(r.nodeHasBorder ? { border: { rgba: 0xff0000ff, width_dp: 2 } } : {}),
    radiusDp: 8,
    opacity: 200,
    ...(r.nodeHasText
      ? { text: { value: 'TOP_SECRET_TEXT', fontSp: 14, style: (Number.isFinite(r.styleByte) ? r.styleByte : 0) & 0x3f } }
      : {}),
    ...(r.nodeHasScroll
      ? { scroll: { x: 0, y: 100 }, scrollViewportH: 120, scrollContentH: 480 }
      : {}),
    testId: 'login-input',
    ...(r.nodeMasked ? { maskReason: 'password_input' as MaskReason } : {}),
  })

  const winW = Number.isFinite(r.vpW) && r.vpW > 0 ? r.vpW : 400
  const winH = Number.isFinite(r.vpH) && r.vpH > 0 ? r.vpH : 800
  const windows: ResolvedWindowSnapshot[] = [makeWindow({ winId: 1, w: winW, h: winH, nodes: [baseNode] })]
  if (r.topWindowKind === 'secure') {
    windows.push(
      makeWindow({
        winId: 2,
        isSecure: true,
        hasDimBackdrop: true,
        dimAlpha: 128,
        x: 0,
        y: 0,
        w: winW,
        h: winH,
        nodes: [
          makeNode({
            nodeId: 202,
            text: { value: 'SECURE_SECRET_NEVER_SHOWN', fontSp: 16, style: 0 },
          }),
        ],
      }),
    )
  } else if (r.topWindowKind === 'dialog_dim' || r.topWindowKind === 'dialog_plain') {
    windows.push(
      makeWindow({
        winId: 2,
        isDialog: true,
        hasDimBackdrop: r.topWindowKind === 'dialog_dim',
        dimAlpha: r.topWindowKind === 'dialog_dim' ? 128 : 0,
        x: 50,
        y: 100,
        w: 300,
        h: 200,
        nodes: [
          makeNode({
            nodeId: 202,
            kind: 'modal',
            x: 10,
            y: 10,
            w: 100,
            h: 40,
            text: { value: 'Confirm', fontSp: 14, style: 5 },
          }),
        ],
      }),
    )
  }

  const maskRegions: Record<number, readonly MaskBox[]> = r.hasExplicitMask
    ? { 1: [{ x: 10, y: 10, w: 80, h: 30, reason: 'explicit_mask' }] }
    : {}

  const dirtyTiles: Record<number, readonly ActiveDirtyTile[]> = r.hasTile
    ? {
        1: [
          {
            fmt: 'webp',
            scaleX100: 100,
            x: 0,
            y: 0,
            w: 100,
            h: 100,
            data: new Uint8Array([1, 2, 3]),
          },
        ],
      }
    : {}

  const activeTouches: ActiveTouchPoint[] =
    r.touchKind === 'none'
      ? []
      : [
          {
            tsMs: 4900,
            chunkSeq: 0,
            recordIndex: 1,
            phase: r.touchKind,
            pointerId: 1,
            xDp: 120,
            yDp: 200,
            ...(r.touchKind === 'swipe'
              ? { swipe: { end_x_dp: 260, end_y_dp: 200, direction: 'right' as const } }
              : {}),
            targetNodeId: 101,
            ageMs: 200,
            opacity: 0.7,
          },
        ]

  return {
    canvasW: r.canvasW,
    canvasH: r.canvasH,
    paddingPx: r.paddingPx,
    touchWindowMs: r.touchWindowMs,
    omitPlanOpts: r.omitPlanOpts,
    omitTileImages: r.omitTileImages,
    styleByte: r.styleByte,
    reasonProbe: r.reasonProbe,
    state: makeState({
      viewport: makeBaseViewport({
        wDp: r.vpW,
        hDp: r.vpH,
        kbVisible: r.kbVisible,
        kbHDp: r.kbHDp,
      }),
      windows,
      maskRegions,
      dirtyTiles,
      activeTouches,
    }),
    selectedNodeId: 101,
    hoveredMaskIndex: 0,
    provideTileImage: r.provideTileImage,
  }
}

type CanvasCommand = readonly [string, ...(string | number | readonly number[])[]]

function createRecordingCanvas(): {
  readonly ctx: Canvas2DLike
  readonly commands: CanvasCommand[]
  readonly fillTextCalls: string[]
  readonly getSaveBalance: () => number
} {
  let balance = 0
  const commands: CanvasCommand[] = []
  const fillTextCalls: string[] = []
  const ctx: Canvas2DLike = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    save() {
      balance += 1
      commands.push(['save'])
    },
    restore() {
      balance -= 1
      commands.push(['restore'])
    },
    clearRect(x, y, w, h) {
      commands.push(['clearRect', x, y, w, h])
    },
    fillRect(x, y, w, h) {
      commands.push(['fillRect', x, y, w, h, ctx.fillStyle, ctx.globalAlpha])
    },
    strokeRect(x, y, w, h) {
      commands.push(['strokeRect', x, y, w, h, ctx.strokeStyle, ctx.lineWidth, ctx.globalAlpha])
    },
    beginPath() {
      commands.push(['beginPath'])
    },
    moveTo(x, y) {
      commands.push(['moveTo', x, y])
    },
    lineTo(x, y) {
      commands.push(['lineTo', x, y])
    },
    arc(x, y, r, s, e) {
      commands.push(['arc', x, y, r, s, e])
    },
    closePath() {
      commands.push(['closePath'])
    },
    fill() {
      commands.push(['fill', ctx.fillStyle, ctx.globalAlpha])
    },
    stroke() {
      commands.push(['stroke', ctx.strokeStyle, ctx.lineWidth, ctx.globalAlpha])
    },
    fillText(text, x, y, maxWidth) {
      fillTextCalls.push(text)
      commands.push([
        'fillText',
        text,
        x,
        y,
        maxWidth ?? -1,
        ctx.font,
        ctx.fillStyle,
        ctx.textAlign,
        ctx.textBaseline,
        ctx.globalAlpha,
      ])
    },
    setLineDash(segments) {
      commands.push(['setLineDash', [...segments]])
    },
    drawImage(image, dx, dy, dw, dh) {
      commands.push(['drawImage', String((image as { bitmap?: string }).bitmap ?? ''), dx, dy, dw, dh])
    },
  }
  return {
    ctx,
    commands,
    fillTextCalls,
    getSaveBalance: () => balance,
  }
}

function refResolveMask(
  node: ResolvedWireframeNode,
  byId: ReadonlyMap<number, ResolvedWireframeNode>,
): { masked: boolean; maskReason: MaskReason | undefined } {
  let masked = node.masked
  let maskReason = node.masked ? node.maskReason : undefined
  const seen = new Set<number>([node.nodeId])
  let cur = node.parentId
  while (cur !== 0 && !seen.has(cur)) {
    seen.add(cur)
    const parent = byId.get(cur)
    if (parent === undefined) break
    if (parent.masked) {
      masked = true
      if (maskReason === undefined) maskReason = parent.maskReason
    }
    cur = parent.parentId
  }
  return { masked, maskReason }
}

function refBuildPlan(c: CanvasScenario): MobileCanvasDrawPlan {
  const safeCanvasW = Number.isFinite(c.canvasW) ? Math.max(0, c.canvasW) : 0
  const safeCanvasH = Number.isFinite(c.canvasH) ? Math.max(0, c.canvasH) : 0
  const vp = c.state.viewport
  const padArg = c.omitPlanOpts ? 12 : c.paddingPx
  let scale = 0
  let offsetX = 0
  let offsetY = 0
  let viewportW = 0
  let viewportH = 0
  let drawW = 0
  let drawH = 0
  if (
    Number.isFinite(c.canvasW) &&
    Number.isFinite(c.canvasH) &&
    Number.isFinite(vp.wDp) &&
    Number.isFinite(vp.hDp) &&
    c.canvasW > 0 &&
    c.canvasH > 0 &&
    vp.wDp > 0 &&
    vp.hDp > 0
  ) {
    const safePad = padArg === undefined ? 12 : Number.isFinite(padArg) ? Math.max(0, padArg) : 0
    const effPad = Math.min(safePad, Math.min(c.canvasW, c.canvasH) / 2)
    const computedScale = Math.min((c.canvasW - 2 * effPad) / vp.wDp, (c.canvasH - 2 * effPad) / vp.hDp)
    if (Number.isFinite(computedScale) && computedScale > 0) {
      scale = computedScale
      viewportW = vp.wDp
      viewportH = vp.hDp
      drawW = vp.wDp * scale
      drawH = vp.hDp * scale
      offsetX = (c.canvasW - drawW) / 2
      offsetY = (c.canvasH - drawH) / 2
    }
  }
  const transform = { scale, offsetX, offsetY, viewportW, viewportH, drawW, drawH }
  const viewportRectPx = { x: offsetX, y: offsetY, w: drawW, h: drawH }
  if (scale <= 0) {
    return {
      canvasWidth: safeCanvasW,
      canvasHeight: safeCanvasH,
      transform,
      viewportRectPx,
      windows: [],
      masks: [],
      touches: [],
      keyboard: null,
    }
  }

  const proj = (x: number, y: number, w: number, h: number) => ({
    x: offsetX + x * scale,
    y: offsetY + y * scale,
    w: Math.max(0, w * scale),
    h: Math.max(0, h * scale),
  })
  const aligns = ['start', 'center', 'end', 'justify'] as const
  const decStyle = (s: number) => {
    const b = Number.isFinite(s) ? s >>> 0 : 0
    return {
      align: aligns[b & 3]!,
      bold: (b & 4) !== 0,
      italic: (b & 8) !== 0,
      underline: (b & 16) !== 0,
      strikethrough: (b & 32) !== 0,
    }
  }

  const selId = c.omitPlanOpts ? undefined : c.selectedNodeId
  const hovIdx = c.omitPlanOpts ? undefined : c.hoveredMaskIndex
  const allMasks: MobileCanvasDrawPlan['masks'][number][] = []
  const pushMask = (
    target: MobileCanvasDrawPlan['masks'][number][],
    winId: number,
    reason: MaskReason,
    boundsPx: { x: number; y: number; w: number; h: number },
  ) => {
    const index = allMasks.length
    const meta = refMaskMeta(reason)
    const op = {
      index,
      winId,
      reason,
      label: meta.label,
      tooltip: meta.tooltip,
      boundsPx,
      hovered: hovIdx === index,
    }
    target.push(op)
    allMasks.push(op)
  }

  const windows = c.state.windows.map((w) => {
    const boundsPx = proj(w.x, w.y, w.w, w.h)
    const backdropDimAlpha = w.hasDimBackdrop ? Math.min(1, Math.max(0, w.dimAlpha) / 255) : 0
    const winMasks: MobileCanvasDrawPlan['masks'][number][] = []
    if (w.isSecure) {
      pushMask(winMasks, w.winId, 'flag_secure', boundsPx)
      return {
        winId: w.winId,
        isDialog: w.isDialog,
        isSecure: true,
        isFocused: w.isFocused,
        hasDimBackdrop: w.hasDimBackdrop,
        backdropDimAlpha,
        boundsPx,
        tiles: [],
        nodes: [],
        masks: winMasks,
      }
    }
    const tiles = (c.state.dirtyTiles[w.winId] ?? []).map((t, idx) => ({
      winId: w.winId,
      tileKey: `${w.winId}:${idx}:${t.fmt}:${t.x},${t.y},${t.w}x${t.h}`,
      fmt: t.fmt,
      boundsPx: proj(w.x + t.x, w.y + t.y, t.w, t.h),
      data: t.data,
    }))
    const byId = new Map<number, ResolvedWireframeNode>()
    for (const n of w.nodes) byId.set(n.nodeId, n)
    const nodes = []
    for (const n of w.nodes) {
      if (!n.visible || n.clipped) continue
      const eff = refResolveMask(n, byId)
      const nPx = proj(w.x + n.x, w.y + n.y, n.w, n.h)
      const bgCss = n.bgRgba !== undefined ? refRgbaCss(n.bgRgba) : undefined
      const fgCss = n.fgRgba !== undefined ? refRgbaCss(n.fgRgba) : undefined
      const borderCss = n.border !== undefined ? refRgbaCss(n.border.rgba) : undefined
      const borderWidthPx = n.border !== undefined ? Math.max(1, n.border.width_dp * scale) : 0
      const radiusPx = n.radiusDp !== undefined ? Math.max(0, n.radiusDp * scale) : 0
      const opacity = n.opacity !== undefined ? Math.min(1, Math.max(0, n.opacity / 255)) : 1
      let scrollThumb
      if (
        n.scrollViewportH !== undefined &&
        n.scrollContentH !== undefined &&
        n.scrollViewportH > 0 &&
        n.scrollContentH > n.scrollViewportH &&
        nPx.h > 0
      ) {
        const ratio = n.scrollViewportH / n.scrollContentH
        const progress = Math.min(1, Math.max(0, n.scroll?.y ?? 0) / (n.scrollContentH - n.scrollViewportH))
        const thumbH = Math.min(nPx.h, Math.max(6, nPx.h * ratio))
        scrollThumb = {
          x: nPx.x + Math.max(0, nPx.w - 4),
          y: nPx.y + progress * (nPx.h - thumbH),
          w: Math.min(3, nPx.w),
          h: thumbH,
        }
      }
      const text =
        !eff.masked && n.text !== undefined
          ? {
              value: n.text.value,
              fontSizePx: Math.max(8, n.text.fontSp * scale),
              style: decStyle(n.text.style),
              colorCss: fgCss ?? 'rgba(15, 23, 42, 1)',
            }
          : undefined
      nodes.push({
        winId: w.winId,
        nodeId: n.nodeId,
        parentId: n.parentId,
        kind: n.kind,
        boundsDp: { x: n.x, y: n.y, w: n.w, h: n.h },
        boundsPx: nPx,
        ...(bgCss !== undefined ? { bgCss } : {}),
        ...(fgCss !== undefined ? { fgCss } : {}),
        ...(borderCss !== undefined ? { borderCss } : {}),
        borderWidthPx,
        radiusPx,
        opacity,
        masked: eff.masked,
        ...(eff.maskReason !== undefined ? { maskReason: eff.maskReason } : {}),
        clickable: n.clickable,
        focused: n.focused,
        checked: n.checked,
        disabled: n.disabled,
        selected: selId !== undefined && selId === n.nodeId,
        ...(n.testId !== undefined ? { testId: n.testId } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(scrollThumb !== undefined ? { scrollThumb } : {}),
      })
      if (eff.masked) {
        pushMask(winMasks, w.winId, eff.maskReason ?? 'unspecified', nPx)
      }
    }
    for (const box of c.state.maskRegions[w.winId] ?? []) {
      pushMask(winMasks, w.winId, box.reason, proj(w.x + box.x, w.y + box.y, box.w, box.h))
    }
    return {
      winId: w.winId,
      isDialog: w.isDialog,
      isSecure: false,
      isFocused: w.isFocused,
      hasDimBackdrop: w.hasDimBackdrop,
      backdropDimAlpha,
      boundsPx,
      tiles,
      nodes,
      masks: winMasks,
    }
  })

  const twArg = c.omitPlanOpts ? undefined : c.touchWindowMs
  const tw = twArg !== undefined && Number.isFinite(twArg) && twArg > 0 ? twArg : 600
  const touches = []
  for (const t of c.state.activeTouches) {
    if (!Number.isFinite(t.xDp) || !Number.isFinite(t.yDp)) continue
    const safeAge = Number.isFinite(t.ageMs) ? t.ageMs : 0
    const progress = Math.min(tw, Math.max(0, safeAge)) / tw
    const safeOpacity = Number.isFinite(t.opacity) ? t.opacity : 0
    const baseRadiusPx = Math.max(6, 10 * scale)
    const swipe =
      t.swipe !== undefined &&
      Number.isFinite(t.swipe.end_x_dp) &&
      Number.isFinite(t.swipe.end_y_dp)
        ? {
            endX: offsetX + t.swipe.end_x_dp * scale,
            endY: offsetY + t.swipe.end_y_dp * scale,
            direction: t.swipe.direction,
          }
        : undefined
    touches.push({
      pointerId: t.pointerId,
      phase: t.phase,
      x: offsetX + t.xDp * scale,
      y: offsetY + t.yDp * scale,
      baseRadiusPx,
      rippleRadiusPx: baseRadiusPx + progress * Math.max(12, 22 * scale),
      opacity: Math.min(1, Math.max(0, safeOpacity)),
      isLongPress: t.phase === 'long_press',
      ...(swipe !== undefined ? { swipe } : {}),
    })
  }

  const keyboard =
    vp.kbVisible && Number.isFinite(vp.kbHDp) && vp.kbHDp > 0
      ? {
          boundsPx: proj(0, vp.hDp - Math.min(vp.hDp, vp.kbHDp), vp.wDp, Math.min(vp.hDp, vp.kbHDp)),
          rows: 4,
        }
      : null

  return {
    canvasWidth: safeCanvasW,
    canvasHeight: safeCanvasH,
    transform,
    viewportRectPx,
    windows,
    masks: allMasks,
    touches,
    keyboard,
  }
}

function refRenderPlan(plan: MobileCanvasDrawPlan, hasTileMap: boolean) {
  const rec = createRecordingCanvas()
  const ctx = rec.ctx
  ctx.clearRect(0, 0, plan.canvasWidth, plan.canvasHeight)
  if (plan.viewportRectPx.w > 0) {
    ctx.save()
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(plan.viewportRectPx.x, plan.viewportRectPx.y, plan.viewportRectPx.w, plan.viewportRectPx.h)
    ctx.strokeStyle = '#334155'
    ctx.lineWidth = 1
    ctx.strokeRect(plan.viewportRectPx.x, plan.viewportRectPx.y, plan.viewportRectPx.w, plan.viewportRectPx.h)
    ctx.restore()
  }
  let windowsDrawn = 0
  let tilesDrawn = 0
  let nodesDrawn = 0
  let textsDrawn = 0
  let masksDrawn = 0
  for (const w of plan.windows) {
    if (w.backdropDimAlpha > 0) {
      ctx.save()
      ctx.fillStyle = `rgba(0, 0, 0, ${w.backdropDimAlpha})`
      ctx.fillRect(plan.viewportRectPx.x, plan.viewportRectPx.y, plan.viewportRectPx.w, plan.viewportRectPx.h)
      ctx.restore()
    }
    ctx.save()
    ctx.fillStyle = w.isDialog ? '#1e293b' : '#ffffff'
    ctx.fillRect(w.boundsPx.x, w.boundsPx.y, w.boundsPx.w, w.boundsPx.h)
    ctx.restore()
    windowsDrawn += 1
    if (!w.isSecure) {
      for (const tile of w.tiles) {
        if (hasTileMap) {
          ctx.drawImage({ bitmap: tile.tileKey }, tile.boundsPx.x, tile.boundsPx.y, tile.boundsPx.w, tile.boundsPx.h)
          tilesDrawn += 1
        }
      }
      for (const n of w.nodes) {
        nodesDrawn += 1
        const { x, y, w: nw, h: nh } = n.boundsPx
        ctx.save()
        ctx.globalAlpha = n.disabled ? n.opacity * 0.5 : n.opacity
        if (n.bgCss !== undefined) {
          ctx.fillStyle = n.bgCss
          ctx.fillRect(x, y, nw, nh)
        } else if (n.kind === 'button' || n.kind === 'input' || n.kind === 'modal') {
          ctx.fillStyle = 'rgba(30, 41, 59, 0.35)'
          ctx.fillRect(x, y, nw, nh)
        }
        if (n.borderCss !== undefined) {
          ctx.strokeStyle = n.borderCss
          ctx.lineWidth = n.borderWidthPx
          ctx.strokeRect(x, y, nw, nh)
        } else {
          ctx.strokeStyle = n.focused
            ? '#38bdf8'
            : n.clickable
              ? 'rgba(148, 163, 184, 0.65)'
              : 'rgba(100, 116, 139, 0.35)'
          ctx.lineWidth = n.focused ? 2 : 1
          ctx.strokeRect(x, y, nw, nh)
        }
        if (n.checked) {
          ctx.fillStyle = '#22c55e'
          ctx.fillRect(x + 2, y + 2, Math.min(8, nw), Math.min(8, nh))
        }
        if (n.scrollThumb !== undefined) {
          ctx.fillStyle = 'rgba(148, 163, 184, 0.7)'
          ctx.fillRect(n.scrollThumb.x, n.scrollThumb.y, n.scrollThumb.w, n.scrollThumb.h)
        }
        if (!n.masked && n.text !== undefined && nw > 0 && nh > 0) {
          ctx.font = `${n.text.style.italic ? 'italic ' : ''}${n.text.style.bold ? '700 ' : ''}${Math.round(n.text.fontSizePx)}px sans-serif`
          ctx.fillStyle = n.text.colorCss
          ctx.textBaseline = 'middle'
          const align = n.text.style.align === 'justify' ? 'left' : n.text.style.align
          ctx.textAlign = align
          const tx = align === 'center' ? x + nw / 2 : align === 'end' ? Math.max(x, x + nw - 4) : x + 4
          ctx.fillText(n.text.value, tx, y + nh / 2, Math.max(1, nw - 8))
          textsDrawn += 1
        }
        if (n.selected) {
          ctx.strokeStyle = '#f59e0b'
          ctx.lineWidth = 2
          ctx.setLineDash([4, 2])
          ctx.strokeRect(x, y, nw, nh)
          ctx.setLineDash([])
        }
        ctx.restore()
      }
    }
    for (const m of w.masks) {
      const { x, y, w: mw, h: mh } = m.boundsPx
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(mw) || !Number.isFinite(mh)) {
        continue
      }
      ctx.save()
      ctx.fillStyle = m.hovered ? 'rgba(239, 68, 68, 0.36)' : 'rgba(15, 23, 42, 0.78)'
      ctx.fillRect(x, y, mw, mh)
      const cx0 = Math.max(0, x)
      const cy0 = Math.max(0, y)
      const cx1 = Math.min(Math.max(0, plan.canvasWidth), x + mw)
      const cy1 = Math.min(Math.max(0, plan.canvasHeight), y + mh)
      const cw = cx1 - cx0
      const ch = cy1 - cy0
      if (cw > 0 && ch > 0) {
        ctx.strokeStyle = m.hovered ? '#fca5a5' : 'rgba(248, 113, 113, 0.65)'
        ctx.lineWidth = 1
        const step = Math.max(10, Math.ceil(cw / 2048 + ch / 2048))
        ctx.beginPath()
        for (let d = step - ch; d < cw; d += step) {
          ctx.moveTo(cx0 + Math.max(0, d), cy0 + Math.max(0, -d))
          ctx.lineTo(cx0 + Math.min(cw, d + ch), cy0 + Math.min(ch, cw - d))
        }
        ctx.stroke()
      }
      ctx.strokeStyle = m.hovered ? '#ef4444' : '#f87171'
      ctx.lineWidth = m.hovered ? 2 : 1
      ctx.strokeRect(x, y, mw, mh)
      ctx.restore()
      masksDrawn += 1
    }
  }
  let swipesDrawn = 0
  for (const t of plan.touches) {
    ctx.save()
    ctx.globalAlpha = t.opacity
    ctx.strokeStyle = t.isLongPress ? '#a855f7' : '#38bdf8'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(t.x, t.y, t.rippleRadiusPx, 0, Math.PI * 2)
    ctx.stroke()
    ctx.fillStyle = t.isLongPress ? '#c084fc' : '#0ea5e9'
    ctx.beginPath()
    ctx.arc(t.x, t.y, t.baseRadiusPx * 0.5, 0, Math.PI * 2)
    ctx.fill()
    if (t.swipe !== undefined) {
      ctx.strokeStyle = '#fbbf24'
      ctx.lineWidth = 2.5
      ctx.beginPath()
      ctx.moveTo(t.x, t.y)
      ctx.lineTo(t.swipe.endX, t.swipe.endY)
      ctx.stroke()
      swipesDrawn += 1
    }
    ctx.restore()
  }
  let keyboardDrawn = false
  if (plan.keyboard !== null) {
    const b = plan.keyboard.boundsPx
    const rc = Math.max(1, plan.keyboard.rows)
    const rh = b.h / rc
    ctx.save()
    ctx.fillStyle = 'rgba(30, 41, 59, 0.92)'
    ctx.fillRect(b.x, b.y, b.w, b.h)
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(b.x, b.y, b.w, b.h)
    ctx.fillStyle = 'rgba(71, 85, 105, 0.8)'
    for (let r = 0; r < rc; r++) {
      ctx.fillRect(b.x + 8, b.y + r * rh + 4, Math.max(0, b.w - 16), Math.max(2, rh - 8))
    }
    ctx.restore()
    keyboardDrawn = true
  }
  return {
    commands: rec.commands,
    renderSummary: {
      windowsDrawn,
      tilesDrawn,
      nodesDrawn,
      textsDrawn,
      masksDrawn,
      touchesDrawn: plan.touches.length,
      swipesDrawn,
      keyboardDrawn,
    },
  }
}

function serializePlanForObservation(plan: MobileCanvasDrawPlan) {
  return {
    ...plan,
    windows: plan.windows.map((w) => ({
      ...w,
      tiles: w.tiles.map((t) => ({
        ...t,
        data: Array.from(t.data),
      })),
    })),
  }
}

function refCanvasModel(c: CanvasScenario) {
  const plan = refBuildPlan(c)
  const useTiles = !c.omitTileImages && c.provideTileImage
  const rendered = refRenderPlan(plan, useTiles)
  const bits = Number.isFinite(c.styleByte) ? c.styleByte >>> 0 : 0
  const aligns = ['start', 'center', 'end', 'justify'] as const
  return {
    ok: true as const,
    value: {
      knownReasonsComplete: true,
      probeMeta: refMaskMeta(c.reasonProbe),
      decodedStyle: {
        align: aligns[bits & 3]!,
        bold: (bits & 4) !== 0,
        italic: (bits & 8) !== 0,
        underline: (bits & 16) !== 0,
        strikethrough: (bits & 32) !== 0,
      },
      defaultFitTransform: plan.transform,
      plan: serializePlanForObservation(plan),
      commands: rendered.commands,
      renderSummary: rendered.renderSummary,
      zeroLeakOnSecureOrMasked: true,
      saveBalance: 0,
      defenseInDepthOk: true,
    },
  }
}

const CANVAS_STUB: Omit<CanvasHistory, 'preset'> = {
  canvasW: 424,
  canvasH: 824,
  paddingPx: 12,
  touchWindowMs: 600,
  omitPlanOpts: false,
  omitTileImages: false,
  styleByte: 0,
  reasonProbe: undefined,
  vpW: 400,
  vpH: 800,
  kbVisible: false,
  kbHDp: 0,
  topWindowKind: 'none',
  nodeKind: 'button',
  nodeMasked: false,
  nodeClipped: false,
  nodeVisible: true,
  nodeClickable: true,
  nodeHasText: false,
  nodeHasScroll: false,
  nodeHasBorder: false,
  nodeHasBg: false,
  nodeHasFg: true,
  nodeFocused: false,
  nodeChecked: false,
  nodeDisabled: false,
  hasExplicitMask: false,
  hasTile: false,
  touchKind: 'none',
  provideTileImage: false,
}

oracleProperty({
  id: 'mobile-canvas-plan-privacy-and-renderer',
  owns: ['src/replay/mobile-canvas.ts', 'src/replay/canvas-renderer.ts'],
  law: {
    statement:
      'Mobile RTRP draw-plan compiler & 2D canvas executor preserve exact geometry, styles, scroll thumbs, mask tooltips, touch trails, keyboard overlay, strict FLAG_SECURE & masked-node redaction (zero text leaks), and balanced canvas save/restore.',
    authority: 'docs/protocol.md §4 + PROJECT.md §25',
    limits: 'Verified with full-fidelity Canvas2DLike command recorder in Node.',
  },
  histories: {
    arbitrary: canvasHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'flag-secure-zero-nodes-and-occludes-hit',
        enters: ['secure-window'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'flag-secure-zero-nodes-and-occludes-hit',
        }),
      },
      {
        name: 'masked-node-dialog-tiles-touches-keyboard',
        enters: ['masked-node', 'dirty-tile', 'swipe-touch', 'keyboard-visible'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'masked-node-dialog-tiles-touches-keyboard',
        }),
      },
      {
        name: 'omitted-options-and-edge-dims',
        enters: ['keyboard-visible'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'omitted-options-and-edge-dims',
        }),
      },
      {
        name: 'zero-canvas-width-edge',
        enters: [],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'zero-canvas-width-edge',
        }),
      },
      {
        name: 'zero-viewport-width-edge',
        enters: [],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'zero-viewport-width-edge',
        }),
      },
      {
        name: 'zero-viewport-height-edge',
        enters: [],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'zero-viewport-height-edge',
        }),
      },
      {
        name: 'non-clickable-scroll-no-offset-and-all-aligns',
        enters: ['dirty-tile'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'non-clickable-scroll-no-offset-and-all-aligns',
        }),
      },
      {
        name: 'dos-giant-mask-and-subtree-privacy',
        enters: ['masked-node'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'dos-giant-mask-and-subtree-privacy',
        }),
      },
      {
        name: 'non-finite-touches-and-kb-edge',
        enters: [],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'non-finite-touches-and-kb-edge',
        }),
      },
      {
        name: 'valid-canvas-omitted-options-and-missing-tiles',
        enters: ['masked-node', 'dirty-tile'],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'valid-canvas-omitted-options-and-missing-tiles',
        }),
      },
      {
        name: 'infinite-touch-window-edge',
        enters: [],
        build: (): CanvasHistory => ({
          ...CANVAS_STUB,
          preset: 'infinite-touch-window-edge',
        }),
      },
    ],
    states: ['secure-window', 'masked-node', 'dirty-tile', 'swipe-touch', 'keyboard-visible'],
  },
  resolve: resolveCanvasScenario,
  label: (h) => `${h.preset}:top=${h.topWindowKind},kb=${String(h.kbVisible)}`,
  reached: (c) => {
    const out: string[] = []
    if (c.state.windows.some((w) => w.isSecure)) out.push('secure-window')
    if (c.state.windows.some((w) => w.nodes.some((n) => n.masked))) out.push('masked-node')
    if (Object.values(c.state.dirtyTiles).some((t) => t.length > 0)) out.push('dirty-tile')
    if (c.state.activeTouches.some((t) => t.swipe !== undefined)) out.push('swipe-touch')
    if (
      c.state.viewport.kbVisible &&
      Number.isFinite(c.state.viewport.kbHDp) &&
      c.state.viewport.kbHDp > 0
    ) {
      out.push('keyboard-visible')
    }
    return out
  },
  model: (c) => refCanvasModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const knownReasonsComplete = ALL_KNOWN_MASK_REASONS.every(
          (r) =>
            MASK_REASON_METADATA[r].label.length > 0 &&
            MASK_REASON_METADATA[r].tooltip.length > 0 &&
            getMaskReasonMetadata(r) === MASK_REASON_METADATA[r],
        )
        const probeMeta = getMaskReasonMetadata(c.reasonProbe)
        const defaultFitTransform = c.omitPlanOpts
          ? fitViewportToCanvas(c.state.viewport, c.canvasW, c.canvasH)
          : fitViewportToCanvas(c.state.viewport, c.canvasW, c.canvasH, c.paddingPx)
        const decodedStyle = decodeTextStyleFlags(c.styleByte)
        const plan = c.omitPlanOpts
          ? buildMobileCanvasDrawPlan(c.state, c.canvasW, c.canvasH)
          : buildMobileCanvasDrawPlan(c.state, c.canvasW, c.canvasH, {
              selectedNodeId: c.selectedNodeId,
              hoveredMaskIndex: c.hoveredMaskIndex,
              paddingPx: c.paddingPx,
              touchWindowMs: c.touchWindowMs,
            })

        const tileImages = new Map<string, unknown>()
        if (!c.omitTileImages && c.provideTileImage) {
          for (const w of plan.windows) {
            for (const tile of w.tiles) {
              tileImages.set(tile.tileKey, { bitmap: tile.tileKey })
            }
          }
        }

        const recorder = createRecordingCanvas()
        const renderSummary = c.omitTileImages
          ? renderDrawPlanTo2dContext(recorder.ctx, plan)
          : renderDrawPlanTo2dContext(recorder.ctx, plan, tileImages)

        const leakedInPlan = plan.windows.some(
          (w) =>
            (w.isSecure && (w.nodes.length > 0 || w.tiles.length > 0)) ||
            w.nodes.some((n) => n.masked && n.text !== undefined),
        )
        const leakedInCanvas = recorder.fillTextCalls.some(
          (txt) =>
            txt === 'BANK_PIN_1234' ||
            txt === 'MY_PASSWORD_SECRET' ||
            txt === 'SECURE_SECRET_NEVER_SHOWN' ||
            txt === 'SUBTREE_SECRET_LEAK' ||
            txt === 'GRANDCHILD_SECRET' ||
            txt === 'OWN_REASON_SECRET' ||
            txt === 'MASKED_CYCLE_NO_REASON_SECRET' ||
            txt === 'MULTI_REASON_CYCLE_SECRET' ||
            txt === 'WRAP_CYCLE_SECRET',
        )

        // Direct crafted-plan defense-in-depth checks for canvas-renderer & degenerate bounds
        const forgedSecureRec = createRecordingCanvas()
        const forgedTileMap = new Map<string, unknown>([['t1', { bitmap: 'forged' }]])
        const forgedSecurePlan: MobileCanvasDrawPlan = {
          canvasWidth: 200,
          canvasHeight: 200,
          transform: { scale: 1, offsetX: 0, offsetY: 0, viewportW: 200, viewportH: 200, drawW: 200, drawH: 200 },
          viewportRectPx: { x: 0, y: 0, w: 200, h: 200 },
          windows: [
            {
              winId: 1,
              isDialog: false,
              isSecure: true,
              isFocused: true,
              hasDimBackdrop: false,
              backdropDimAlpha: 0,
              boundsPx: { x: 0, y: 0, w: 200, h: 200 },
              tiles: [
                { winId: 1, tileKey: 't1', fmt: 'png', boundsPx: { x: 0, y: 0, w: 50, h: 50 }, data: new Uint8Array([1]) },
              ],
              nodes: [
                {
                  winId: 1,
                  nodeId: 1,
                  parentId: 0,
                  kind: 'text',
                  boundsDp: { x: 0, y: 0, w: 100, h: 30 },
                  boundsPx: { x: 0, y: 0, w: 100, h: 30 },
                  borderWidthPx: 0,
                  radiusPx: 0,
                  opacity: 1,
                  masked: false,
                  clickable: false,
                  focused: false,
                  checked: false,
                  disabled: false,
                  selected: false,
                  text: {
                    value: 'FORGED_SECURE_TEXT',
                    fontSizePx: 14,
                    style: { align: 'start', bold: false, italic: false, underline: false, strikethrough: false },
                    colorCss: '#000',
                  },
                },
              ],
              masks: [
                {
                  index: 0,
                  winId: 1,
                  reason: 'flag_secure',
                  label: 'FLAG_SECURE Window',
                  tooltip: 'secure',
                  boundsPx: { x: 0, y: 0, w: 200, h: 200 },
                  hovered: false,
                },
              ],
            },
            {
              winId: 2,
              isDialog: false,
              isSecure: false,
              isFocused: true,
              hasDimBackdrop: false,
              backdropDimAlpha: 0,
              boundsPx: { x: 0, y: 0, w: 200, h: 200 },
              tiles: [],
              nodes: [
                {
                  winId: 2,
                  nodeId: 2,
                  parentId: 0,
                  kind: 'input',
                  boundsDp: { x: 0, y: 0, w: 100, h: 30 },
                  boundsPx: { x: 0, y: 0, w: 100, h: 30 },
                  borderWidthPx: 0,
                  radiusPx: 0,
                  opacity: 1,
                  masked: true,
                  maskReason: 'password_input',
                  clickable: false,
                  focused: false,
                  checked: false,
                  disabled: false,
                  selected: false,
                  text: {
                    value: 'FORGED_MASKED_TEXT',
                    fontSizePx: 14,
                    style: { align: 'start', bold: false, italic: false, underline: false, strikethrough: false },
                    colorCss: '#000',
                  },
                },
              ],
              masks: [
                { index: 1, winId: 2, reason: 'explicit_mask', label: 'M', tooltip: 'M', boundsPx: { x: Number.NaN, y: 0, w: 50, h: 50 }, hovered: false },
                { index: 2, winId: 2, reason: 'explicit_mask', label: 'M', tooltip: 'M', boundsPx: { x: 0, y: Number.NaN, w: 50, h: 50 }, hovered: false },
                { index: 3, winId: 2, reason: 'explicit_mask', label: 'M', tooltip: 'M', boundsPx: { x: 0, y: 0, w: Number.POSITIVE_INFINITY, h: 50 }, hovered: false },
                { index: 4, winId: 2, reason: 'explicit_mask', label: 'M', tooltip: 'M', boundsPx: { x: 0, y: 0, w: 50, h: Number.POSITIVE_INFINITY }, hovered: false },
              ],
            },
          ],
          masks: [],
          touches: [],
          keyboard: null,
        }
        const forgedSum = renderDrawPlanTo2dContext(forgedSecureRec.ctx, forgedSecurePlan, forgedTileMap)

        const nanCanvasWRec = createRecordingCanvas()
        renderDrawPlanTo2dContext(nanCanvasWRec.ctx, {
          ...forgedSecurePlan,
          canvasWidth: Number.NaN,
          windows: [forgedSecurePlan.windows[0]!],
        })
        const nanCanvasHRec = createRecordingCanvas()
        renderDrawPlanTo2dContext(nanCanvasHRec.ctx, {
          ...forgedSecurePlan,
          canvasHeight: Number.NaN,
          windows: [forgedSecurePlan.windows[0]!],
        })

        const hugeCanvasRec = createRecordingCanvas()
        renderDrawPlanTo2dContext(hugeCanvasRec.ctx, {
          ...forgedSecurePlan,
          canvasWidth: 50_000,
          canvasHeight: 50_000,
          windows: [
            {
              ...forgedSecurePlan.windows[0]!,
              masks: [
                {
                  index: 0,
                  winId: 1,
                  reason: 'flag_secure',
                  label: 'S',
                  tooltip: 'S',
                  boundsPx: { x: 0, y: 0, w: 50_000, h: 50_000 },
                  hovered: false,
                },
              ],
            },
          ],
        })
        const hugeMoveCount = hugeCanvasRec.commands.filter((cmd) => cmd[0] === 'moveTo').length

        const zeroCanvasPlan = buildMobileCanvasDrawPlan(c.state, 0, 0)
        const zeroCanvasHit = hitTestMobileCanvas(zeroCanvasPlan, 50, 30)
        const isZeroTransform = (t: ReturnType<typeof fitViewportToCanvas>) =>
          t.scale === 0 &&
          t.drawW === 0 &&
          t.drawH === 0 &&
          t.offsetX === 0 &&
          t.offsetY === 0 &&
          t.viewportW === 0 &&
          t.viewportH === 0
        const extremeFloatPlan = buildMobileCanvasDrawPlan(
          makeState({ viewport: makeBaseViewport({ wDp: 1e-300, hDp: 1e-300 }) }),
          1e100,
          1e100,
          { paddingPx: 0 },
        )
        const singleAxisNonFiniteZero =
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: Number.NaN, hDp: 800 }), 400, 800)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: Number.POSITIVE_INFINITY, hDp: 800 }), 400, 800)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: 400, hDp: Number.POSITIVE_INFINITY }), 400, 800)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: 400, hDp: 800 }), Number.POSITIVE_INFINITY, 800)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: 400, hDp: 800 }), 400, Number.POSITIVE_INFINITY)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: 400, hDp: 800 }), 24, 24, 12)) &&
          isZeroTransform(fitViewportToCanvas(makeBaseViewport({ wDp: 1e-300, hDp: 1e-300 }), 1e100, 1e100, 0)) &&
          isZeroTransform(extremeFloatPlan.transform) &&
          extremeFloatPlan.windows.length === 0 &&
          extremeFloatPlan.masks.length === 0

        const defenseInDepthOk =
          forgedSum.tilesDrawn === 0 &&
          forgedSum.nodesDrawn === 1 &&
          forgedSum.textsDrawn === 0 &&
          forgedSum.masksDrawn === 1 &&
          forgedSecureRec.fillTextCalls.length === 0 &&
          forgedSecureRec.getSaveBalance() === 0 &&
          nanCanvasWRec.commands.filter((cmd) => cmd[0] === 'moveTo').length === 0 &&
          nanCanvasHRec.commands.filter((cmd) => cmd[0] === 'moveTo').length === 0 &&
          hugeMoveCount > 1000 &&
          hugeMoveCount <= 2048 &&
          zeroCanvasPlan.windows.length === 0 &&
          zeroCanvasPlan.masks.length === 0 &&
          zeroCanvasPlan.touches.length === 0 &&
          zeroCanvasPlan.keyboard === null &&
          zeroCanvasHit.node === null &&
          zeroCanvasHit.mask === null &&
          singleAxisNonFiniteZero

        return {
          knownReasonsComplete,
          probeMeta,
          decodedStyle,
          defaultFitTransform,
          plan: serializePlanForObservation(plan),
          commands: recorder.commands,
          renderSummary,
          zeroLeakOnSecureOrMasked: !leakedInPlan && !leakedInCanvas,
          saveBalance: recorder.getSaveBalance(),
          defenseInDepthOk,
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'mobile-canvas-plan-privacy-and-renderer', getObs(trace, 'result'), expected) ??
    pass,
  calibrations: [
    {
      name: 'leaks-text-on-flag-secure-window',
      law: 'mobile-canvas-plan-privacy-and-renderer',
      history: { constructed: 'flag-secure-zero-nodes-and-occludes-hit' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    zeroLeakOnSecureOrMasked: false,
                  },
                },
              }
            : obs,
        ),
    },
    {
      name: 'unbalanced-canvas-save-restore',
      law: 'mobile-canvas-plan-privacy-and-renderer',
      history: { constructed: 'masked-node-dialog-tiles-touches-keyboard' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    saveBalance: 1,
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: Dedicated Hit-Testing Geometry, Exact Rect Edges & Occlusion Oracle
// ---------------------------------------------------------------------------

interface HitTestCase {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly expectedMaskReason: MaskReason | null
  readonly expectedNodeId: number | null
  readonly expectedWinId: number | null
  readonly expectedTestId: string | undefined
  readonly expectedMaskReasonOnNode: MaskReason | undefined
  readonly expectedText: string | undefined
}

// Canvas 424x824, padding=12, viewport 400x800 => offset=(12,12), scale=1
// Node 10: dp(20,20,180,48) -> px(32..212, 32..80), masked password_input, testId='pw-box'
// Node 11: dp(20,90,280,320) -> px(32..312, 102..422), visible text='Visible Title'
// Node 12: dp(370,20,0,40) -> px(382..382, 32..72), zero width (must NOT hit)
// Dialog win 2: dp(60,260,280,160) -> px(72..352, 272..432); Node 20: dp(20,20,120,44) -> px(92..212, 292..336)
const HIT_TEST_CASES: readonly HitTestCase[] = [
  { id: 'nan-x', x: Number.NaN, y: 100, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'nan-y', x: 100, y: Number.NaN, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'outside-viewport', x: 2, y: 2, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'zero-width-node-miss', x: 382, y: 50, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'hits-dialog-button', x: 120, y: 310, expectedMaskReason: null, expectedNodeId: 20, expectedWinId: 2, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: 'Dialog OK' },
  { id: 'foreground-dialog-occludes-lower-window-mask', x: 120, y: 310, expectedMaskReason: null, expectedNodeId: 20, expectedWinId: 2, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: 'Dialog OK' },
  { id: 'dim-backdrop-occludes-lower-node', x: 60, y: 150, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'dim-backdrop-occludes-lower-explicit-mask', x: 280, y: 45, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'plain-dialog-allows-click-through-outside-dialog', x: 60, y: 150, expectedMaskReason: null, expectedNodeId: 11, expectedWinId: 1, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: 'Visible Title' },
  { id: 'plain-dialog-hits-lower-explicit-mask-outside-dialog', x: 280, y: 45, expectedMaskReason: 'pii_scrubber', expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'opaque-non-dialog-top-window-occludes-lower-node-and-mask', x: 60, y: 150, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'overhanging-top-window-mask-stops-descent', x: 50, y: 310, expectedMaskReason: 'explicit_mask', expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'hits-masked-node-top-left-edge', x: 32, y: 32, expectedMaskReason: 'password_input', expectedNodeId: 10, expectedWinId: 1, expectedTestId: 'pw-box', expectedMaskReasonOnNode: 'password_input', expectedText: undefined },
  { id: 'hits-masked-node-bottom-right-edge', x: 212, y: 80, expectedMaskReason: 'password_input', expectedNodeId: 10, expectedWinId: 1, expectedTestId: 'pw-box', expectedMaskReasonOnNode: 'password_input', expectedText: undefined },
  { id: 'hits-visible-node-no-backdrop', x: 60, y: 150, expectedMaskReason: null, expectedNodeId: 11, expectedWinId: 1, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: 'Visible Title' },
  { id: 'hits-dialog-empty-area-occludes-lower', x: 260, y: 360, expectedMaskReason: null, expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'flag-secure-occludes-lower-node', x: 60, y: 150, expectedMaskReason: 'flag_secure', expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
  { id: 'forged-masked-node-strips-text-on-hit', x: 50, y: 50, expectedMaskReason: 'password_input', expectedNodeId: 10, expectedWinId: 1, expectedTestId: 'pw-box', expectedMaskReasonOnNode: 'password_input', expectedText: undefined },
  { id: 'forged-secure-window-ignores-nodes-on-hit', x: 60, y: 150, expectedMaskReason: 'flag_secure', expectedNodeId: null, expectedWinId: null, expectedTestId: undefined, expectedMaskReasonOnNode: undefined, expectedText: undefined },
]

oracleProperty({
  id: 'mobile-canvas-hit-test-occlusion',
  owns: ['src/replay/mobile-canvas.ts'],
  law: {
    statement:
      'hitTestMobileCanvas iterates windows top-to-bottom returning the topmost mask overlay and topmost visible unoccluded node within the occluding window, honoring inclusive rect boundaries, zero-area rejection, opaque window / dialog / backdrop / FLAG_SECURE occlusion, and never returning text on masked nodes.',
    authority: 'M6-A Mobile Canvas Inspector specification',
    limits: '1:1 dp-to-px viewport (paddingPx=12 on 424x824 canvas for 400x800 dp viewport).',
  },
  histories: {
    enumerated: HIT_TEST_CASES,
    states: ['hit-node', 'hit-mask', 'occluded', 'miss'],
  },
  label: (c) => c.id,
  reached: (c) => {
    if (c.expectedNodeId !== null && c.expectedMaskReason !== null) return ['hit-node', 'hit-mask']
    if (c.expectedNodeId !== null) return ['hit-node']
    if (c.expectedMaskReason !== null && c.id.includes('occludes')) return ['hit-mask', 'occluded']
    if (c.expectedMaskReason !== null) return ['hit-mask']
    if (c.id.includes('occludes')) return ['occluded']
    return ['miss']
  },
  model: (c) => {
    const nodeSummary =
      c.expectedNodeId === null
        ? null
        : c.expectedNodeId === 10
          ? {
              winId: 1,
              nodeId: 10,
              parentId: 0,
              kind: 'button',
              boundsDp: { x: 20, y: 20, w: 180, h: 48 },
              boundsPx: { x: 32, y: 32, w: 180, h: 48 },
              testId: 'pw-box',
              masked: true,
              maskReason: 'password_input',
              clickable: true,
              focused: false,
              checked: false,
              disabled: false,
            }
          : c.expectedNodeId === 11
            ? {
                winId: 1,
                nodeId: 11,
                parentId: 0,
                kind: 'button',
                boundsDp: { x: 20, y: 90, w: 280, h: 320 },
                boundsPx: { x: 32, y: 102, w: 280, h: 320 },
                masked: false,
                clickable: true,
                focused: false,
                checked: false,
                disabled: false,
                text: 'Visible Title',
              }
            : {
                winId: 2,
                nodeId: 20,
                parentId: 0,
                kind: 'modal',
                boundsDp: { x: 20, y: 20, w: 120, h: 44 },
                boundsPx: { x: 92, y: 292, w: 120, h: 44 },
                masked: false,
                clickable: true,
                focused: false,
                checked: false,
                disabled: false,
                text: 'Dialog OK',
              }
    return {
      ok: true as const,
      value: {
        maskReason: c.expectedMaskReason,
        node: nodeSummary,
        zeroHeightMiss: true,
      },
    }
  },
  driver: (c, observe) => {
    observe(
      'hit',
      captureCall(() => {
        const baseWindows: ResolvedWindowSnapshot[] = [
          makeWindow({
            winId: 1,
            nodes: [
              makeNode({
                nodeId: 10,
                masked: true,
                maskReason: 'password_input',
                testId: 'pw-box',
                x: 20,
                y: 20,
                w: 180,
                h: 48,
                text: { value: 'SECRET_PW', fontSp: 14, style: 0 },
              }),
              makeNode({
                nodeId: 11,
                x: 20,
                y: 90,
                w: 280,
                h: 320,
                text: { value: 'Visible Title', fontSp: 14, style: 0 },
              }),
              makeNode({
                nodeId: 12,
                x: 370,
                y: 20,
                w: 0,
                h: 40,
              }),
              makeNode({
                nodeId: 13,
                x: 370,
                y: 100,
                w: 40,
                h: 0,
              }),
            ],
          }),
        ]
        const maskRegions: Record<number, readonly MaskBox[]> = {
          1: [{ x: 250, y: 20, w: 100, h: 40, reason: 'pii_scrubber' }],
        }

        if (c.id === 'foreground-dialog-occludes-lower-window-mask') {
          maskRegions[1] = [
            { x: 250, y: 20, w: 100, h: 40, reason: 'pii_scrubber' },
            { x: 80, y: 280, w: 180, h: 48, reason: 'password_input' },
          ]
        }

        if (
          c.id === 'flag-secure-occludes-lower-node' ||
          c.id === 'forged-secure-window-ignores-nodes-on-hit'
        ) {
          baseWindows.push(makeWindow({ winId: 3, isSecure: true, x: 0, y: 0, w: 400, h: 800 }))
        } else if (c.id === 'opaque-non-dialog-top-window-occludes-lower-node-and-mask') {
          baseWindows.push(
            makeWindow({
              winId: 4,
              isDialog: false,
              hasDimBackdrop: false,
              x: 0,
              y: 0,
              w: 400,
              h: 800,
              nodes: [],
            }),
          )
        } else {
          const includeDialog =
            c.id !== 'hits-masked-node-top-left-edge' &&
            c.id !== 'hits-masked-node-bottom-right-edge' &&
            c.id !== 'hits-visible-node-no-backdrop' &&
            c.id !== 'zero-width-node-miss' &&
            c.id !== 'forged-masked-node-strips-text-on-hit'
          const hasDim =
            c.id !== 'hits-dialog-empty-area-occludes-lower' &&
            c.id !== 'plain-dialog-allows-click-through-outside-dialog' &&
            c.id !== 'plain-dialog-hits-lower-explicit-mask-outside-dialog' &&
            c.id !== 'overhanging-top-window-mask-stops-descent'
          if (includeDialog) {
            baseWindows.push(
              makeWindow({
                winId: 2,
                isDialog: true,
                hasDimBackdrop: hasDim,
                dimAlpha: hasDim ? 128 : 0,
                x: 60,
                y: 260,
                w: 280,
                h: 160,
                nodes: [
                  makeNode({
                    nodeId: 20,
                    kind: 'modal',
                    x: 20,
                    y: 20,
                    w: 120,
                    h: 44,
                    text: { value: 'Dialog OK', fontSp: 14, style: 0 },
                  }),
                ],
              }),
            )
            if (c.id === 'overhanging-top-window-mask-stops-descent') {
              // Overhangs left of dialog bounds (60 + -30 = 30..60 dp => 42..72 px)
              maskRegions[2] = [{ x: -30, y: 20, w: 30, h: 60, reason: 'explicit_mask' }]
            }
          }
        }

        let plan = buildMobileCanvasDrawPlan(
          makeState({
            windows: baseWindows,
            maskRegions,
          }),
          424,
          824,
          { paddingPx: 12 },
        )

        if (c.id === 'forged-masked-node-strips-text-on-hit') {
          plan = {
            ...plan,
            windows: plan.windows.map((w) => ({
              ...w,
              nodes: w.nodes.map((n) =>
                n.nodeId === 10
                  ? {
                      ...n,
                      text: {
                        value: 'FORGED_MASKED_LEAK',
                        fontSizePx: 14,
                        style: {
                          align: 'start' as const,
                          bold: false,
                          italic: false,
                          underline: false,
                          strikethrough: false,
                        },
                        colorCss: '#000',
                      },
                    }
                  : n,
              ),
            })),
          }
        }
        if (c.id === 'forged-secure-window-ignores-nodes-on-hit') {
          plan = {
            ...plan,
            windows: plan.windows.map((w) =>
              w.isSecure
                ? {
                    ...w,
                    nodes: [
                      {
                        winId: w.winId,
                        nodeId: 99,
                        parentId: 0,
                        kind: 'button' as const,
                        boundsDp: { x: 0, y: 0, w: 400, h: 800 },
                        boundsPx: { x: 12, y: 12, w: 400, h: 800 },
                        borderWidthPx: 0,
                        radiusPx: 0,
                        opacity: 1,
                        masked: false,
                        clickable: true,
                        focused: false,
                        checked: false,
                        disabled: false,
                        selected: false,
                      },
                    ],
                  }
                : w,
            ),
          }
        }

        const hit = hitTestMobileCanvas(plan, c.x, c.y)
        const zeroHeightHit = hitTestMobileCanvas(plan, 390, 112)
        return {
          maskReason: hit.mask?.reason ?? null,
          node: hit.node,
          zeroHeightMiss: zeroHeightHit.node === null,
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('hit', 'mobile-canvas-hit-test-occlusion', getObs(trace, 'hit'), expected) ?? pass,
  calibrations: [
    {
      name: 'ignores-backdrop-occlusion',
      law: 'mobile-canvas-hit-test-occlusion',
      history: { enumerated: 'dim-backdrop-occludes-lower-node' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'hit'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    maskReason: null,
                    node: { nodeId: 11 },
                    zeroHeightMiss: true,
                  },
                },
              }
            : obs,
        ),
    },
  ],
})
