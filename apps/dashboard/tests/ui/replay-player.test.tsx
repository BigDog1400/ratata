// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { encodeChunk } from '@ratata/replay-protocol'
import type { LifecycleState, Platform, RtrpChunk, RtrpRecord } from '@ratata/replay-protocol'
import { ApiError } from '../../src/api'
import type {
  EventRecord,
  ProjectRecord,
  ReplayEventsResponse,
  ReplaySessionMeta,
  ReplaySessionSummary,
} from '../../src/api'
import {
  MobileCanvasStage,
  redactDrawPlanForMaskBoxes,
} from '../../src/features/replays/mobile-canvas-stage'
import { WebRrwebStage } from '../../src/features/replays/web-rrweb-stage'
import {
  buildMobileCanvasDrawPlan,
  loadReplaySession,
  reconstructMobileFrameAt,
} from '../../src/replay'
import {
  DEFAULT_PROJECT,
  clickElement,
  createMockApiClient,
  findButtonByText,
  mountDashboard,
  setSelectValue,
  waitFor,
} from './test-utils'

const WEB_SESSION_ID = '01941234-5678-7abc-8def-aaaaaaaaaaaa'
const WEB_SESSION_ID_2 = '01941234-5678-7abc-8def-bbbbbbbbbbbb'
const MOBILE_SESSION_ID = '01941234-5678-7abc-8def-cccccccccccc'
const WINDOW_ID = '01941234-5678-7abc-8def-111111111111'

const SECRET_PASSWORD_TEXT = 'SUPER_SECRET_PASSWORD_123'

// Minimal valid 1x1 PNG bytes for pre-redacted dirty tile testing
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89,
])

function buildWebRrwebStream(
  sessionId: string,
  eventCount: 1 | 3,
  headingText = 'Acme Replay DOM',
): Uint8Array {
  const baseTs = 1_780_300_000_000
  const metaEvent = JSON.stringify({
    type: 4,
    timestamp: baseTs,
    data: { href: 'https://app.acme.test/', width: 1024, height: 768 },
  })
  const fullSnapshot = JSON.stringify({
    type: 2,
    timestamp: baseTs + 100,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          {
            type: 2,
            id: 2,
            tagName: 'html',
            attributes: {},
            childNodes: [
              {
                type: 2,
                id: 3,
                tagName: 'head',
                attributes: {},
                childNodes: [],
              },
              {
                type: 2,
                id: 4,
                tagName: 'body',
                attributes: {},
                childNodes: [
                  {
                    type: 2,
                    id: 5,
                    tagName: 'h1',
                    attributes: {},
                    childNodes: [{ type: 3, id: 6, textContent: headingText }],
                  },
                ],
              },
            ],
          },
        ],
      },
      initialOffset: { top: 0, left: 0 },
    },
  })
  const incremental = JSON.stringify({
    type: 3,
    timestamp: baseTs + 2_000,
    data: { source: 2, type: 2, id: 5, x: 100, y: 120 },
  })

  const lines = eventCount === 1 ? [metaEvent] : [metaEvent, fullSnapshot, incremental]
  const chunk: RtrpChunk = {
    header: {
      compression: 'none',
      capture_mode: 'web_rrweb_ndjson',
      has_crc32: true,
      is_final: true,
      has_full_snapshot: eventCount === 3,
      session_id: sessionId,
      window_id: WINDOW_ID,
      chunk_seq: 0,
      base_ts_ms: baseTs,
      end_ts_ms: baseTs + 2_000,
      platform: 'web',
      viewport_w: 1024,
      viewport_h: 768,
      density_x100: 100,
      orientation: 'landscape_left',
      sdk_ver: '0.1.0',
      extensions: new Uint8Array(0),
    },
    payload: {
      kind: 'web_rrweb_ndjson',
      data: lines,
    },
  }
  return encodeChunk(chunk)
}

function buildMobileStream(): { readonly stream: Uint8Array; readonly baseTs: number } {
  const baseTs = 1_780_400_000_000
  // String table indices (1-based; 0 = empty):
  // 1: "Android 14", 2: "Pixel 6a", 3: "2.4.0", 4: "/checkout", 5: "/home",
  // 6: "Submit Order", 7: "submit_btn", 8: SECRET_PASSWORD_TEXT, 9: "password_input"
  const records: readonly RtrpRecord[] = [
    {
      delta_ts_ms: 0,
      payload: {
        type: 'string_table_append',
        strings: [
          'Android 14',
          'Pixel 6a',
          '2.4.0',
          '/checkout',
          '/home',
          'Submit Order',
          'submit_btn',
          SECRET_PASSWORD_TEXT,
          'password_input',
        ],
      },
    },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'session_meta',
        os_ver_sid: 1,
        device_model_sid: 2,
        app_ver_sid: 3,
        total_ram_mb: 4096,
        device_flags: 0,
        mask_policy: 1,
        clock_skew_hint_ms: 0,
      },
    },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'navigation_event',
        route_sid: 4,
        prev_route_sid: 5,
        nav_type: 'push',
      },
    },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'lifecycle_event',
        state: 'foreground',
        dropped_count: 0,
      },
    },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'keyframe',
        windows: [
          {
            win_id: 1,
            win_flags: 0x08, // focused
            x: 0,
            y: 0,
            w: 390,
            h: 844,
            dim_alpha: 0,
            nodes: [
              {
                node_id: 10,
                parent_id: 0,
                kind: 'button',
                visible: true,
                masked: false,
                clipped: false,
                clickable: true,
                focused: false,
                checked: false,
                disabled: false,
                x: 20,
                y: 80,
                w: 350,
                h: 64,
                bg_rgba: 0x2563ebff,
                fg_rgba: 0xffffffff,
                text: { text_sid: 6, font_sp: 16, style: 0x04 },
                test_id_sid: 7,
              },
              {
                node_id: 20,
                parent_id: 0,
                kind: 'input',
                visible: true,
                masked: true,
                clipped: false,
                clickable: true,
                focused: true,
                checked: false,
                disabled: false,
                x: 20,
                y: 220,
                w: 350,
                h: 64,
                bg_rgba: 0x1e293bff,
                fg_rgba: 0xf8fafcff,
                test_id_sid: 9,
                mask_reason: 'password_input',
              },
              {
                // Child inside masked password input: wire-valid, MUST inherit parent mask_reason & redact text!
                node_id: 21,
                parent_id: 20,
                kind: 'text',
                visible: true,
                masked: false,
                clipped: false,
                clickable: false,
                focused: false,
                checked: false,
                disabled: false,
                x: 24,
                y: 224,
                w: 342,
                h: 56,
                text: { text_sid: 8, font_sp: 14, style: 0 },
                test_id_sid: 9,
              },
            ],
          },
        ],
      },
    },
    {
      delta_ts_ms: 50,
      payload: {
        type: 'dirty_tile_frame',
        win_id: 1,
        fmt: 'png',
        scale_x100: 100,
        tiles: [{ x: 20, y: 340, w: 120, h: 80, data: TINY_PNG_BYTES }],
      },
    },
    {
      delta_ts_ms: 100,
      payload: {
        type: 'viewport_event',
        w_dp: 390,
        h_dp: 844,
        orientation: 'portrait',
        kb_visible: true,
        kb_h_dp: 240,
        safe_top: 24,
        safe_bottom: 16,
      },
    },
    {
      delta_ts_ms: 150,
      payload: {
        type: 'touch_event',
        phase: 'tap',
        pointer_id: 1,
        x_dp: 195,
        y_dp: 112,
        target_node_id: 10,
      },
    },
    // Long inactivity gap (> 10_000 ms) before second touch at +18_000 ms
    {
      delta_ts_ms: 18_000,
      payload: {
        type: 'touch_event',
        phase: 'tap',
        pointer_id: 1,
        x_dp: 195,
        y_dp: 112,
        target_node_id: 10,
      },
    },
  ]

  const chunk: RtrpChunk = {
    header: {
      compression: 'none',
      capture_mode: 'mobile_wireframe_tiles',
      has_crc32: true,
      is_final: true,
      has_full_snapshot: true,
      session_id: MOBILE_SESSION_ID,
      window_id: WINDOW_ID,
      chunk_seq: 0,
      base_ts_ms: baseTs,
      end_ts_ms: baseTs + 18_000,
      platform: 'android',
      viewport_w: 390,
      viewport_h: 844,
      density_x100: 300,
      orientation: 'portrait',
      sdk_ver: '0.1.0',
      extensions: new Uint8Array(0),
    },
    payload: {
      kind: 'mobile',
      data: records,
    },
  }
  return { stream: encodeChunk(chunk), baseTs }
}

function makeReplayMeta(summary: ReplaySessionSummary): ReplaySessionMeta {
  return {
    ...summary,
    stream_total_bytes: summary.total_bytes,
    windows: [WINDOW_ID],
    segments: [
      {
        window_id: WINDOW_ID,
        chunk_seq: 0,
        stream_offset: 0,
        byte_len: summary.total_bytes,
        start_ts_ms: summary.start_ts_ms,
        end_ts_ms: summary.end_ts_ms,
        capture_mode: summary.capture_mode,
        has_full_snapshot: summary.has_full_snapshot,
        storage: 'local',
        expires_at_ms: summary.expires_at_ms,
      },
    ],
  }
}

interface SpyCanvas2DContext {
  fillStyle: string
  strokeStyle: string
  lineWidth: number
  globalAlpha: number
  font: string
  textAlign: CanvasTextAlign
  textBaseline: CanvasTextBaseline
  save: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  clearRect: ReturnType<typeof vi.fn>
  fillRect: ReturnType<typeof vi.fn>
  strokeRect: ReturnType<typeof vi.fn>
  beginPath: ReturnType<typeof vi.fn>
  moveTo: ReturnType<typeof vi.fn>
  lineTo: ReturnType<typeof vi.fn>
  arc: ReturnType<typeof vi.fn>
  closePath: ReturnType<typeof vi.fn>
  fill: ReturnType<typeof vi.fn>
  stroke: ReturnType<typeof vi.fn>
  fillText: ReturnType<typeof vi.fn>
  setLineDash: ReturnType<typeof vi.fn>
  drawImage: ReturnType<typeof vi.fn>
}

function createSpyCanvas2DContext(): SpyCanvas2DContext {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '12px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    save: vi.fn(),
    restore: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    drawImage: vi.fn(),
  }
}

// jsdom@26 lacks the standard HTMLIFrameElement.prototype.sandbox DOMTokenList IDL getter
// even though getAttribute('sandbox') is supported. Reflecting the real attribute lets
// @rrweb/replay@2.4.1 verify `sandbox="allow-same-origin"` cleanly in jsdom tests.
if (
  typeof HTMLIFrameElement !== 'undefined' &&
  !('sandbox' in HTMLIFrameElement.prototype)
) {
  Object.defineProperty(HTMLIFrameElement.prototype, 'sandbox', {
    configurable: true,
    get(this: HTMLIFrameElement) {
      const raw = this.getAttribute('sandbox') ?? ''
      return raw.trim().length === 0 ? [] : raw.trim().split(/\s+/)
    },
  })
}

describe('View 8 Unified Session Replay List & Player tests', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.body.innerHTML = ''
  })

  it('Replays List: filters by platform/capture_mode and navigates to replay player', async () => {
    const webSummary: ReplaySessionSummary = {
      session_id: WEB_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_web',
      platform: 'web',
      capture_mode: 'web_rrweb_ndjson',
      start_ts_ms: 1_780_300_000_000,
      end_ts_ms: 1_780_300_045_000,
      duration_ms: 45_000,
      chunk_count: 3,
      total_bytes: 28_672,
      viewport_w: 1280,
      viewport_h: 720,
      has_full_snapshot: true,
      expires_at_ms: 1_780_900_000_000,
    }
    const mobileSummary: ReplaySessionSummary = {
      session_id: MOBILE_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_android',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: 1_780_400_000_000,
      end_ts_ms: 1_780_400_018_000,
      duration_ms: 18_000,
      chunk_count: 2,
      total_bytes: 16_384,
      viewport_w: 390,
      viewport_h: 844,
      has_full_snapshot: true,
      expires_at_ms: 1_780_900_000_000,
    }

    const listReplays = vi.fn(
      async (_projectId: number, params?: { platform?: string; capture_mode?: string }) => {
        const all = [webSummary, mobileSummary]
        const items = all.filter(
          (item) =>
            (params?.platform === undefined || item.platform === params.platform) &&
            (params?.capture_mode === undefined || item.capture_mode === params.capture_mode),
        )
        return { items, has_more: false }
      },
    )

    const client = createMockApiClient({
      listReplays,
      getReplayMeta: vi.fn(async () => makeReplayMeta(webSummary)),
      getReplayStream: vi.fn(async () => buildWebRrwebStream(WEB_SESSION_ID, 1)),
      getReplayEvents: vi.fn(async () => ({ session_id: WEB_SESSION_ID, events: [] })),
    })

    const mounted = await mountDashboard({ client, initialPath: '/replays' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(WEB_SESSION_ID)
        expect(mounted.container.textContent).toContain(MOBILE_SESSION_ID)
      })

      const platformSelect = mounted.container.querySelector<HTMLSelectElement>('#replays-platform')!
      await setSelectValue(platformSelect, 'web')
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(WEB_SESSION_ID)
        expect(mounted.container.textContent).not.toContain(MOBILE_SESSION_ID)
      })

      // Click session link -> navigates into Replay Player
      const sessionLink = mounted.container.querySelector<HTMLAnchorElement>(
        `a[href="/replays/${WEB_SESSION_ID}"]`,
      )!
      await clickElement(sessionLink)
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(`Replay: ${WEB_SESSION_ID}`)
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('Web Mode (< 2 rrweb events): renders informative fallback safely and NEVER mounts Replayer iframe', async () => {
    const stream = buildWebRrwebStream(WEB_SESSION_ID, 1)
    const meta = makeReplayMeta({
      session_id: WEB_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_web',
      platform: 'web',
      capture_mode: 'web_rrweb_ndjson',
      start_ts_ms: 1_780_300_000_000,
      end_ts_ms: 1_780_300_000_000,
      duration_ms: 0,
      chunk_count: 1,
      total_bytes: stream.byteLength,
      viewport_w: 1024,
      viewport_h: 768,
      has_full_snapshot: false,
      expires_at_ms: 1_780_900_000_000,
    })

    const client = createMockApiClient({
      getReplayMeta: vi.fn(async () => meta),
      getReplayStream: vi.fn(async () => stream),
      getReplayEvents: vi.fn(async () => ({ session_id: WEB_SESSION_ID, events: [] })),
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${WEB_SESSION_ID}`,
    })
    try {
      await waitFor(() => {
        const fallback = mounted.container.querySelector('[data-testid="web-replayer-fallback"]')
        expect(fallback).not.toBeNull()
        expect(fallback?.textContent).toContain('insufficient_events')
        expect(fallback?.textContent).toContain('Events: 1')
      })
      expect(mounted.container.querySelector('iframe')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('Web Mode (>= 2 rrweb events): mounts real @rrweb/replay Replayer with sandbox without allow-scripts, cleans up on session switch, and destroys cleanly on unmount', async () => {
    const stream1 = buildWebRrwebStream(WEB_SESSION_ID, 3, 'Session One DOM')
    const stream2 = buildWebRrwebStream(WEB_SESSION_ID_2, 3, 'Session Two DOM')

    const makeWebMeta = (sid: string, len: number) =>
      makeReplayMeta({
        session_id: sid,
        project_id: 1,
        distinct_id: 'user_web',
        platform: 'web',
        capture_mode: 'web_rrweb_ndjson',
        start_ts_ms: 1_780_300_000_000,
        end_ts_ms: 1_780_300_002_000,
        duration_ms: 2_000,
        chunk_count: 1,
        total_bytes: len,
        viewport_w: 1024,
        viewport_h: 768,
        has_full_snapshot: true,
        expires_at_ms: 1_780_900_000_000,
      })

    const summary1 = makeWebMeta(WEB_SESSION_ID, stream1.byteLength)
    const summary2 = makeWebMeta(WEB_SESSION_ID_2, stream2.byteLength)

    const client = createMockApiClient({
      listReplays: vi.fn(async () => ({ items: [summary1, summary2], has_more: false })),
      getReplayMeta: vi.fn(async (_pid, sid) =>
        sid === WEB_SESSION_ID_2 ? summary2 : summary1,
      ),
      getReplayStream: vi.fn(async (_pid, sid) =>
        sid === WEB_SESSION_ID_2 ? stream2 : stream1,
      ),
      getReplayEvents: vi.fn(async (_pid, sid) => ({ session_id: sid, events: [] })),
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${WEB_SESSION_ID}`,
    })

    try {
      await waitFor(() => {
        const hostEl = mounted.container.querySelector<HTMLElement>('[data-testid="web-replayer-host"]')
        expect(hostEl).not.toBeNull()
        const iframe = hostEl?.querySelector('iframe')
        expect(iframe).not.toBeNull()
        const sandboxAttr = iframe?.getAttribute('sandbox') ?? ''
        expect(sandboxAttr).not.toContain('allow-scripts')
        expect(sandboxAttr).toContain('allow-same-origin')
        // Confirm real @rrweb/replay@2.4.1 rebuilt session 1 snapshot inside the sandboxed iframe
        expect(iframe?.contentDocument?.body?.textContent).toContain('Session One DOM')
      })

      expect(mounted.container.querySelectorAll('.replayer-wrapper')).toHaveLength(1)

      // Navigate back to replays list and switch to session 2 -> verifies destroy() on switch
      const backLink = mounted.container.querySelector<HTMLAnchorElement>('a[href="/replays"]')!
      await clickElement(backLink)
      await waitFor(() => {
        expect(mounted.container.querySelector('.replayer-wrapper')).toBeNull()
        expect(mounted.container.querySelector(`a[href="/replays/${WEB_SESSION_ID_2}"]`)).not.toBeNull()
      })

      await clickElement(
        mounted.container.querySelector<HTMLAnchorElement>(`a[href="/replays/${WEB_SESSION_ID_2}"]`)!,
      )
      await waitFor(() => {
        const hostEl = mounted.container.querySelector<HTMLElement>('[data-testid="web-replayer-host"]')
        const iframe = hostEl?.querySelector('iframe')
        expect(iframe).not.toBeNull()
        expect(iframe?.getAttribute('sandbox') ?? '').not.toContain('allow-scripts')
        expect(iframe?.contentDocument?.body?.textContent).toContain('Session Two DOM')
        expect(mounted.container.querySelectorAll('.replayer-wrapper')).toHaveLength(1)
      })
    } finally {
      await mounted.unmount()
    }

    // Verify destroy() cleaned up the wrapper and iframe with zero residual DOM nodes
    expect(document.querySelector('.replayer-wrapper')).toBeNull()
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('Mobile Mode (<canvas>): renders RTRP v1 wireframes + dirty tiles, revokes all tile ObjectURLs on unmount, shows mask tooltips, zero masked text leak in inspector, speed/skip-inactivity controls & clickable virtualized timeline', async () => {
    const { stream, baseTs } = buildMobileStream()
    const productEvents: readonly EventRecord[] = [
      {
        uuid: 'pe-1',
        project_id: 1,
        event: 'screen_loaded',
        distinct_id: 'user_android',
        timestamp: new Date(baseTs + 100).toISOString(),
        ts_ms: baseTs + 100,
        seq: 1,
        session_id: MOBILE_SESSION_ID,
        properties: { route: '/checkout' },
        groups: {},
      },
      {
        uuid: 'pe-2',
        project_id: 1,
        event: 'checkout_submitted',
        distinct_id: 'user_android',
        timestamp: new Date(baseTs + 18_000).toISOString(),
        ts_ms: baseTs + 18_000,
        seq: 2,
        session_id: MOBILE_SESSION_ID,
        properties: { total: 99 },
        groups: {},
      },
    ]

    // Precompute exact projected pixel coordinates of button (node 10) and masked password input (node 20)
    const loadedSession = loadReplaySession(stream, productEvents)
    const frameAtStart = reconstructMobileFrameAt(loadedSession, baseTs + 150)!
    const expectedPlan = buildMobileCanvasDrawPlan(frameAtStart, 420, 640)
    const buttonOp = expectedPlan.windows[0]!.nodes.find((n) => n.nodeId === 10)!
    const passwordOp = expectedPlan.windows[0]!.nodes.find((n) => n.nodeId === 20)!
    const btnCenterX = buttonOp.boundsPx.x + buttonOp.boundsPx.w / 2
    const btnCenterY = buttonOp.boundsPx.y + buttonOp.boundsPx.h / 2
    const pwdCenterX = passwordOp.boundsPx.x + passwordOp.boundsPx.w / 2
    const pwdCenterY = passwordOp.boundsPx.y + passwordOp.boundsPx.h / 2

    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) => {
      if (contextId === '2d') {
        return spyCtx as unknown as CanvasRenderingContext2D
      }
      return null
    })

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:tile-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })

    // Capture constructed HTMLImageElement instances so we can fire onload deterministically in jsdom
    const createdImages: HTMLImageElement[] = []
    const NativeImage = globalThis.Image
    vi.spyOn(globalThis, 'Image').mockImplementation(function MockImage() {
      const img = new NativeImage()
      createdImages.push(img)
      return img
    } as unknown as typeof Image)

    const meta = makeReplayMeta({
      session_id: MOBILE_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_android',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 18_000,
      duration_ms: 18_000,
      chunk_count: 1,
      total_bytes: stream.byteLength,
      viewport_w: 390,
      viewport_h: 844,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })

    const client = createMockApiClient({
      getReplayMeta: vi.fn(async () => meta),
      getReplayStream: vi.fn(async () => stream),
      getReplayEvents: vi.fn(async () => ({
        session_id: MOBILE_SESSION_ID,
        events: productEvents,
      })),
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${MOBILE_SESSION_ID}`,
    })
    try {
      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="mobile-replay-canvas"]')).not.toBeNull()
        expect(mounted.container.textContent).toContain('Pixel 6a')
        expect(mounted.container.textContent).toContain('Route: /checkout')
        expect(mounted.container.textContent).toContain('screen_loaded')
        expect(mounted.container.textContent).toContain('checkout_submitted')
      })

      // Seek to +150ms (where dirty tile, keyboard, and touch ripple are active)
      const scrubber = mounted.container.querySelector<HTMLInputElement>(
        'input[aria-label="Replay timeline scrubber"]',
      )!
      const valSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      await act(async () => {
        valSetter?.call(scrubber, '150')
        scrubber.dispatchEvent(new Event('input', { bubbles: true }))
        scrubber.dispatchEvent(new Event('change', { bubbles: true }))
      })

      await waitFor(() => {
        expect(createdUrls.length).toBeGreaterThanOrEqual(1)
        expect(createdImages.length).toBeGreaterThanOrEqual(1)
        expect(mounted.container.textContent).toContain('Keyboard Open')
      })

      // Fire onload on decoded dirty tile image -> verifies drawImage renders tile onto canvas
      await act(async () => {
        for (const img of createdImages) {
          img.onload?.(new Event('load'))
        }
      })
      await waitFor(() => {
        expect(spyCtx.drawImage).toHaveBeenCalled()
        expect(spyCtx.fillRect).toHaveBeenCalled()
        expect(spyCtx.arc).toHaveBeenCalled()
      })

      // Verify fillText NEVER received the masked password string
      const renderedTexts = spyCtx.fillText.mock.calls.map((call) => String(call[0]))
      expect(renderedTexts).toContain('Submit Order')
      expect(renderedTexts).not.toContain(SECRET_PASSWORD_TEXT)

      const canvas = mounted.container.querySelector<HTMLCanvasElement>(
        '[data-testid="mobile-replay-canvas"]',
      )!

      // Hover over masked password input -> displays mask reason tooltip
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('mousemove', {
            clientX: pwdCenterX,
            clientY: pwdCenterY,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        const tooltip = mounted.container.querySelector('[data-testid="mask-reason-tooltip"]')
        expect(tooltip).not.toBeNull()
        expect(tooltip?.textContent).toContain('Password Input')
        expect(tooltip?.textContent).toContain('password input')
      })

      // Click on unmasked button -> Element Inspector shows node properties and visible text
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: btnCenterX,
            clientY: btnCenterY,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        const inspector = mounted.container.querySelector('[data-testid="mobile-element-inspector"]')
        expect(inspector?.textContent).toContain('Node #10')
        expect(inspector?.textContent).toContain('button')
        expect(inspector?.textContent).toContain('submit_btn')
        expect(
          mounted.container.querySelector('[data-testid="inspector-node-text"]')?.textContent,
        ).toBe('Submit Order')
      })

      // Click on masked password input (hits child node #21 inside masked parent #20)
      // -> Element Inspector shows "Redacted on device", inherits "Password Input", & ZERO secret leak
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: pwdCenterX,
            clientY: pwdCenterY,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        const inspector = mounted.container.querySelector('[data-testid="mobile-element-inspector"]')
        expect(inspector?.textContent).toContain('Masked')
        expect(inspector?.textContent).toContain('Password Input')
        expect(
          mounted.container.querySelector('[data-testid="inspector-node-text"]')?.textContent,
        ).toBe('Redacted on device')
        expect(mounted.container.textContent).not.toContain(SECRET_PASSWORD_TEXT)
      })

      // Test speed control and skip-inactivity toggle (inactivity gap markers present)
      expect(
        mounted.container.querySelectorAll('[data-testid="inactivity-gap-marker"]').length,
      ).toBeGreaterThanOrEqual(1)

      await clickElement(findButtonByText(mounted.container, '4x'))
      expect(findButtonByText(mounted.container, '4x').getAttribute('aria-pressed')).toBe('true')

      const readoutBeforeSkip =
        mounted.container.querySelector('[data-testid="replay-time-readout"]')?.textContent ?? ''
      expect(readoutBeforeSkip).toContain('18.0 s')

      const skipSwitch = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Skip inactivity"]',
      )!
      await clickElement(skipSwitch)
      await waitFor(() => {
        expect(skipSwitch.getAttribute('aria-checked')).toBe('true')
        const readoutAfterSkip =
          mounted.container.querySelector('[data-testid="replay-time-readout"]')?.textContent ?? ''
        // Active duration compresses the ~17.85s idle gap
        expect(readoutAfterSkip).not.toContain('18.0 s')
      })

      // Turn skip-inactivity off and click "checkout_submitted" in virtualized event timeline -> seeks to 18.0 s
      await clickElement(skipSwitch)
      await clickElement(findButtonByText(mounted.container, 'checkout_submitted'))
      await waitFor(() => {
        const readout =
          mounted.container.querySelector('[data-testid="replay-time-readout"]')?.textContent ?? ''
        expect(readout).toContain('18.0 s / 18.0 s')
      })
    } finally {
      await mounted.unmount()
    }

    // Strict memory cleanup: EVERY dirty tile ObjectURL must be revoked on unmount
    expect(createdUrls.length).toBeGreaterThanOrEqual(1)
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('Mobile Mode FLAG_SECURE shield: redacts secure window and surfaces FLAG_SECURE explanation without leaking child nodes', async () => {
    const baseTs = 1_780_500_000_000
    const secureChunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x02 | 0x08, // WIN_FLAG_SECURE | WIN_FLAG_FOCUSED
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [],
                },
              ],
            },
          },
        ],
      },
    }
    const stream = encodeChunk(secureChunk)
    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const meta = makeReplayMeta({
      session_id: MOBILE_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_secure',
      platform: 'android',
      capture_mode: 'mobile_wireframe',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 1000,
      duration_ms: 1000,
      chunk_count: 1,
      total_bytes: stream.byteLength,
      viewport_w: 390,
      viewport_h: 844,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })

    const client = createMockApiClient({
      getReplayMeta: vi.fn(async () => meta),
      getReplayStream: vi.fn(async () => stream),
      getReplayEvents: vi.fn(async () => ({ session_id: MOBILE_SESSION_ID, events: [] })),
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${MOBILE_SESSION_ID}`,
    })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('FLAG_SECURE Shield')
      })

      const canvas = mounted.container.querySelector<HTMLCanvasElement>(
        '[data-testid="mobile-replay-canvas"]',
      )!
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', { clientX: 210, clientY: 320, bubbles: true }),
        )
      })
      await waitFor(() => {
        const pinned = mounted.container.querySelector('[data-testid="pinned-mask-explanation"]')
        expect(pinned).not.toBeNull()
        expect(pinned?.textContent).toContain('FLAG_SECURE Window')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-7: Multi-frame same-rect dirty tiles decode fresh Blob URLs, draw updated images, and revoke 100% of ObjectURLs on unmount', async () => {
    const baseTs = 1_780_600_000_000
    const pngA = new Uint8Array([...TINY_PNG_BYTES, 0xaa])
    const webpA = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xcc])
    const pngB = new Uint8Array([...TINY_PNG_BYTES, 0xbb])
    const webpB = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xdd])

    const chunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe_tiles',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 800,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [],
                },
              ],
            },
          },
          {
            delta_ts_ms: 100,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'png',
              scale_x100: 100,
              tiles: [{ x: 10, y: 20, w: 100, h: 100, data: pngA }],
            },
          },
          {
            delta_ts_ms: 150,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'webp',
              scale_x100: 100,
              tiles: [{ x: 150, y: 20, w: 100, h: 100, data: webpA }],
            },
          },
          {
            delta_ts_ms: 600,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'png',
              scale_x100: 100,
              // Exact SAME rect (10, 20, 100, 100) with UPDATED PNG bytes!
              tiles: [{ x: 10, y: 20, w: 100, h: 100, data: pngB }],
            },
          },
          {
            delta_ts_ms: 700,
            payload: {
              type: 'dirty_tile_frame',
              win_id: 1,
              fmt: 'webp',
              scale_x100: 100,
              tiles: [{ x: 10, y: 200, w: 100, h: 100, data: webpB }],
            },
          },
        ],
      },
    }

    const session = loadReplaySession(encodeChunk(chunk), [])
    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:same-rect-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })

    const createdImages: HTMLImageElement[] = []
    const NativeImage = globalThis.Image
    vi.spyOn(globalThis, 'Image').mockImplementation(function MockImage() {
      const img = new NativeImage()
      createdImages.push(img)
      return img
    } as unknown as typeof Image)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      // Render Frame 1 (+200ms) -> 2 tiles decoded (pngA + webpA)
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs + 200}
          />,
        )
      })
      expect(createdUrls).toHaveLength(2)

      await act(async () => {
        for (const img of createdImages) {
          img.onload?.(new Event('load'))
        }
      })

      // Render Frame 2 (+750ms) -> MUST decode 2 more tiles (updated same-rect pngB + webpB = 4 total)
      spyCtx.drawImage.mockClear()
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs + 750}
          />,
        )
      })
      expect(createdUrls).toHaveLength(4)

      await act(async () => {
        for (const img of createdImages.slice(2)) {
          img.onload?.(new Event('load'))
        }
      })

      const drawnSrcs = spyCtx.drawImage.mock.calls.map((call) => (call[0] as HTMLImageElement).src)
      expect(drawnSrcs).toContain('blob:same-rect-3')
      expect(drawnSrcs).toContain('blob:same-rect-4')
      expect(drawnSrcs).not.toContain('blob:same-rect-1')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }

    // 100% URL revocation across all 4 created tile ObjectURLs
    expect(revokedUrls).toEqual(createdUrls)
  })

  it('FIX-8: WebRrwebStage recovers cleanly on direct session switch after a synchronous Replayer mountError', async () => {
    const baseTs = 1_780_700_000_000
    // Malformed 2-event Web stream that passes loadReplaySession but causes Replayer constructor to throw
    const brokenChunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'web_rrweb_ndjson',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: WEB_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 100,
        platform: 'web',
        viewport_w: 1024,
        viewport_h: 768,
        density_x100: 100,
        orientation: 'landscape_left',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'web_rrweb_ndjson',
        data: [
          JSON.stringify({ type: 2, timestamp: baseTs, data: { node: null } }),
          JSON.stringify({ type: 3, timestamp: baseTs + 100, data: null }),
        ],
      },
    }

    const brokenSession = loadReplaySession(encodeChunk(brokenChunk), [])
    const validSession = loadReplaySession(
      buildWebRrwebStream(WEB_SESSION_ID_2, 3, 'Recovered Healthy DOM'),
      [],
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <WebRrwebStage
            sessionId={WEB_SESSION_ID}
            session={brokenSession}
            playing={false}
            speed={1}
            skipInactive={false}
            sessionTsMs={baseTs}
            seekNonce={0}
          />,
        )
      })
      await waitFor(() => {
        const fallback = host.querySelector('[data-testid="web-replayer-fallback"]')
        expect(fallback).not.toBeNull()
        expect(fallback?.textContent).toContain('Web DOM Replay Error')
      })

      // Rerender the SAME component instance (without key remount) with healthy session
      await act(async () => {
        root.render(
          <WebRrwebStage
            sessionId={WEB_SESSION_ID_2}
            session={validSession}
            playing={false}
            speed={1}
            skipInactive={false}
            sessionTsMs={1_780_300_000_000}
            seekNonce={1}
          />,
        )
      })
      await waitFor(() => {
        expect(host.querySelector('[data-testid="web-replayer-fallback"]')).toBeNull()
        const iframe = host.querySelector('iframe')
        expect(iframe).not.toBeNull()
        expect(iframe?.getAttribute('sandbox') ?? '').not.toContain('allow-scripts')
        expect(iframe?.contentDocument?.body?.textContent).toContain('Recovered Healthy DOM')
      })
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-9: ReplayPlayerView preserves Mobile header metadata (Device/App/Route/Lifecycle) when eventsQuery resolves after streamQuery', async () => {
    const { stream, baseTs } = buildMobileStream()
    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const meta = makeReplayMeta({
      session_id: MOBILE_SESSION_ID,
      project_id: 1,
      distinct_id: 'user_race',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 18_000,
      duration_ms: 18_000,
      chunk_count: 1,
      total_bytes: stream.byteLength,
      viewport_w: 390,
      viewport_h: 844,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })

    const client = createMockApiClient({
      getReplayMeta: vi.fn(async () => meta),
      getReplayStream: vi.fn(async () => stream),
      // Deliberately resolve eventsQuery 40ms AFTER streamQuery
      getReplayEvents: vi.fn(
        async () =>
          new Promise<ReplayEventsResponse>((resolve) => {
            setTimeout(() => {
              resolve({ session_id: MOBILE_SESSION_ID, events: [] })
            }, 40)
          }),
      ),
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${MOBILE_SESSION_ID}`,
    })
    try {
      await waitFor(() => {
        const strip = mounted.container.querySelector('[data-testid="replay-metadata-strip"]')
        expect(strip?.textContent).toContain('Pixel 6a (Android 14)')
        expect(strip?.textContent).toContain('2.4.0')
        expect(strip?.textContent).toContain('Route: /checkout')
        expect(strip?.textContent).toContain('Lifecycle: foreground')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-10 & FIX-11: Reconciles Element Inspector across FLAG_SECURE seeks and redacts explicit MaskBox text in both fillText and Inspector', async () => {
    const baseTs = 1_780_800_000_000
    const maskBoxSecret = 'SecretCoveredByMaskBox$777'
    const frame1Label = 'Step 1 Unmasked Label'

    const chunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1_000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'string_table_append',
              strings: [frame1Label, maskBoxSecret],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 50,
                      parent_id: 0,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: true,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 20,
                      y: 40,
                      w: 300,
                      h: 50,
                      text: { text_sid: 1, font_sp: 15, style: 0 },
                    },
                    {
                      // Unmasked node geometrically covered by explicit mask_region below
                      node_id: 60,
                      parent_id: 0,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 30,
                      y: 120,
                      w: 300,
                      h: 60,
                      text: { text_sid: 2, font_sp: 15, style: 0 },
                    },
                  ],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 20, y: 110, w: 320, h: 80, reason: 'explicit_mask' }],
            },
          },
          // Frame 2 (+1000ms): FLAG_SECURE keyframe with 0 nodes
          {
            delta_ts_ms: 1_000,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x02 | 0x08, // WIN_FLAG_SECURE | WIN_FLAG_FOCUSED
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [],
                },
              ],
            },
          },
        ],
      },
    }

    const session = loadReplaySession(encodeChunk(chunk), [])
    const frame1 = reconstructMobileFrameAt(session, baseTs)!
    const plan1 = buildMobileCanvasDrawPlan(frame1, 420, 640)
    const node50 = plan1.windows[0]!.nodes.find((n) => n.nodeId === 50)!
    const node60 = plan1.windows[0]!.nodes.find((n) => n.nodeId === 60)!

    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs}
          />,
        )
      })

      // FIX-11: ctx.fillText must NEVER receive the MaskBox-covered secret text
      const drawnTexts = spyCtx.fillText.mock.calls.map((c) => String(c[0]))
      expect(drawnTexts).toContain(frame1Label)
      expect(drawnTexts).not.toContain(maskBoxSecret)

      const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="mobile-replay-canvas"]')!

      // Click MaskBox-covered node #60 -> Inspector MUST show "Redacted on device" & ZERO secret leak
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: node60.boundsPx.x + node60.boundsPx.w / 2,
            clientY: node60.boundsPx.y + node60.boundsPx.h / 2,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        expect(host.querySelector('[data-testid="pinned-mask-explanation"]')).not.toBeNull()
        expect(host.querySelector('[data-testid="inspector-node-text"]')?.textContent).toBe(
          'Redacted on device',
        )
        expect(host.textContent).not.toContain(maskBoxSecret)
      })

      // Click unmasked node #50 -> Inspector shows Step 1 Unmasked Label
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: node50.boundsPx.x + node50.boundsPx.w / 2,
            clientY: node50.boundsPx.y + node50.boundsPx.h / 2,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        expect(host.querySelector('[data-testid="inspector-node-text"]')?.textContent).toBe(
          frame1Label,
        )
      })

      // FIX-10: Seek to Frame 2 (FLAG_SECURE) -> stale Element Inspector text MUST vanish immediately
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs + 1_000}
          />,
        )
      })
      await waitFor(() => {
        expect(host.textContent).toContain('FLAG_SECURE Shield')
        expect(host.querySelector('[data-testid="inspector-node-text"]')).toBeNull()
        expect(host.textContent).not.toContain(frame1Label)
        expect(host.querySelector('[data-testid="pinned-mask-explanation"]')).toBeNull()
      })
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-A (D6): Hierarchical login screen with ZERO MaskBoxes has zero upward mask contagion and zero-area MaskBox does not redact unmasked text', async () => {
    const baseTs = 1_780_900_000_000
    const chunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1_000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'string_table_append',
              strings: ['login-root', 'login-card', 'pwd-wrapper', 'Enter Password', 'Sign In'],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 1,
                      parent_id: 0,
                      kind: 'container',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 0,
                      y: 0,
                      w: 390,
                      h: 844,
                      test_id_sid: 1,
                    },
                    {
                      node_id: 2,
                      parent_id: 1,
                      kind: 'container',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 16,
                      y: 100,
                      w: 358,
                      h: 300,
                      test_id_sid: 2,
                    },
                    {
                      node_id: 3,
                      parent_id: 2,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 24,
                      y: 180,
                      w: 342,
                      h: 80,
                      test_id_sid: 3,
                      text: { text_sid: 4, font_sp: 14, style: 0 },
                    },
                    {
                      node_id: 4,
                      parent_id: 3,
                      kind: 'input',
                      visible: true,
                      masked: true,
                      mask_reason: 'password_input',
                      clipped: false,
                      clickable: true,
                      focused: true,
                      checked: false,
                      disabled: false,
                      x: 32,
                      y: 210,
                      w: 326,
                      h: 44,
                    },
                    {
                      node_id: 5,
                      parent_id: 2,
                      kind: 'button',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: true,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 32,
                      y: 300,
                      w: 326,
                      h: 48,
                      text: { text_sid: 5, font_sp: 16, style: 0 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    }

    const session = loadReplaySession(encodeChunk(chunk), [])
    const state = reconstructMobileFrameAt(session, baseTs)!
    const rawPlan = buildMobileCanvasDrawPlan(state, 420, 640)
    const redactedPlan = redactDrawPlanForMaskBoxes(rawPlan, state.maskRegions)

    // O(1) fast-path: with ZERO explicit MaskBoxes, returns rawPlan untouched
    expect(redactedPlan).toBe(rawPlan)
    const winNodes = redactedPlan.windows[0]!.nodes
    expect(winNodes.find((n) => n.nodeId === 1)?.masked).toBe(false)
    expect(winNodes.find((n) => n.nodeId === 2)?.masked).toBe(false)
    expect(winNodes.find((n) => n.nodeId === 3)?.masked).toBe(false)
    expect(winNodes.find((n) => n.nodeId === 3)?.text?.value).toBe('Enter Password')
    expect(winNodes.find((n) => n.nodeId === 4)?.masked).toBe(true)
    expect(winNodes.find((n) => n.nodeId === 5)?.masked).toBe(false)

    // Mount MobileCanvasStage: verify 'Enter Password' drawn via fillText and clicking (5, 5) shows Node #1 Unmasked
    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs}
          />,
        )
      })

      const drawnTexts = spyCtx.fillText.mock.calls.map((c) => String(c[0]))
      expect(drawnTexts).toContain('Enter Password')
      expect(drawnTexts).toContain('Sign In')

      const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="mobile-replay-canvas"]')!
      const bgClickX = rawPlan.transform.offsetX + 5 * rawPlan.transform.scale
      const bgClickY = rawPlan.transform.offsetY + 5 * rawPlan.transform.scale
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', { clientX: bgClickX, clientY: bgClickY, bubbles: true }),
        )
      })
      await waitFor(() => {
        const inspector = host.querySelector('[data-testid="mobile-element-inspector"]')
        expect(inspector?.textContent).toContain('Node #1')
        expect(inspector?.textContent).toContain('Unmasked')
        expect(inspector?.textContent).not.toContain('Password Input')
        expect(inspector?.textContent).not.toContain('Redacted on device')
      })
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }

    // Zero-area MaskBox (w: 0, h: 0) MUST NOT redact overlapping unmasked text
    const zeroBoxChunk: RtrpChunk = {
      header: { ...chunk.header },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: { type: 'string_table_append', strings: ['VisibleUnderZeroBox'] },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 10,
                      parent_id: 0,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 20,
                      y: 40,
                      w: 300,
                      h: 50,
                      text: { text_sid: 1, font_sp: 15, style: 0 },
                    },
                  ],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 100, y: 60, w: 0, h: 0, reason: 'explicit_mask' }],
            },
          },
        ],
      },
    }
    const zeroSession = loadReplaySession(encodeChunk(zeroBoxChunk), [])
    const zeroState = reconstructMobileFrameAt(zeroSession, baseTs)!
    const zeroRaw = buildMobileCanvasDrawPlan(zeroState, 420, 640)
    const zeroRedacted = redactDrawPlanForMaskBoxes(zeroRaw, zeroState.maskRegions)
    const zeroNode = zeroRedacted.windows[0]!.nodes.find((n) => n.nodeId === 10)!
    expect(zeroNode.masked).toBe(false)
    expect(zeroNode.text?.value).toBe('VisibleUnderZeroBox')
  })

  it('FIX-A (D6 & D7): Explicit MaskBox inside root container redacts covered secret without masking root, and 2,000-node all_text_policy runs without O(N²) stall', async () => {
    const baseTs = 1_780_950_000_000
    const secretText = 'SecretInBox$999'

    // Part 1: Explicit MaskBox inside full-screen root container
    const explicitBoxChunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1_000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: { type: 'string_table_append', strings: [secretText] },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 1,
                      parent_id: 0,
                      kind: 'container',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 0,
                      y: 0,
                      w: 390,
                      h: 844,
                    },
                    {
                      node_id: 60,
                      parent_id: 1,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 30,
                      y: 120,
                      w: 200,
                      h: 50,
                      text: { text_sid: 1, font_sp: 15, style: 0 },
                    },
                    {
                      node_id: 61,
                      parent_id: 1,
                      kind: 'container',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 30,
                      y: 120,
                      w: 100,
                      h: 40,
                    },
                  ],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 20, y: 110, w: 220, h: 70, reason: 'explicit_mask' }],
            },
          },
        ],
      },
    }

    const explicitSession = loadReplaySession(encodeChunk(explicitBoxChunk), [])
    const explicitState = reconstructMobileFrameAt(explicitSession, baseTs)!
    const explicitRaw = buildMobileCanvasDrawPlan(explicitState, 420, 640)
    const explicitRedacted = redactDrawPlanForMaskBoxes(explicitRaw, explicitState.maskRegions)

    // Root container stays unmasked; secret text and fully-contained inner container ARE redacted
    const rootNode = explicitRedacted.windows[0]!.nodes.find((n) => n.nodeId === 1)!
    const secretNode = explicitRedacted.windows[0]!.nodes.find((n) => n.nodeId === 60)!
    const innerContainer = explicitRedacted.windows[0]!.nodes.find((n) => n.nodeId === 61)!
    expect(rootNode.masked).toBe(false)
    expect(secretNode.masked).toBe(true)
    expect(secretNode.text).toBeUndefined()
    expect(innerContainer.masked).toBe(true)
    expect(innerContainer.maskReason).toBe('explicit_mask')

    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={explicitSession}
            sessionTsMs={baseTs}
          />,
        )
      })
      const drawnTexts = spyCtx.fillText.mock.calls.map((c) => String(c[0]))
      expect(drawnTexts).not.toContain(secretText)

      const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="mobile-replay-canvas"]')!
      // Click outside MaskBox on root background -> Unmasked Node #1
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: explicitRaw.transform.offsetX + 5 * explicitRaw.transform.scale,
            clientY: explicitRaw.transform.offsetY + 5 * explicitRaw.transform.scale,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        const inspector = host.querySelector('[data-testid="mobile-element-inspector"]')
        expect(inspector?.textContent).toContain('Node #1')
        expect(inspector?.textContent).toContain('Unmasked')
      })

      // Click inside MaskBox -> Redacted on device, ZERO secret leak
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('click', {
            clientX: secretNode.boundsPx.x + secretNode.boundsPx.w - 10,
            clientY: secretNode.boundsPx.y + secretNode.boundsPx.h / 2,
            bubbles: true,
          }),
        )
      })
      await waitFor(() => {
        expect(host.querySelector('[data-testid="inspector-node-text"]')?.textContent).toBe(
          'Redacted on device',
        )
        expect(host.textContent).not.toContain(secretText)
      })
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }

    // Part 2 (D7): 2,000-node all_text_policy screen runs without O(N²) stall
    const stressNodes = Array.from({ length: 2_000 }, (_, i) => ({
      node_id: i + 1,
      parent_id: 0,
      kind: 'text' as const,
      visible: true,
      masked: true,
      mask_reason: 'all_text_policy' as const,
      clipped: false,
      clickable: false,
      focused: false,
      checked: false,
      disabled: false,
      x: (i % 20) * 18,
      y: Math.floor(i / 20) * 8,
      w: 16,
      h: 6,
    }))
    const stressChunk: RtrpChunk = {
      header: { ...explicitBoxChunk.header },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: stressNodes,
                },
              ],
            },
          },
        ],
      },
    }
    const stressSession = loadReplaySession(encodeChunk(stressChunk), [])
    const stressState = reconstructMobileFrameAt(stressSession, baseTs)!
    const stressPlan = buildMobileCanvasDrawPlan(stressState, 420, 640)

    // With ZERO explicit MaskBoxes: strict O(1) identity return (< 1 ms)
    const t0 = performance.now()
    const stressNoBox = redactDrawPlanForMaskBoxes(stressPlan, stressState.maskRegions)
    const elapsedNoBoxMs = performance.now() - t0
    expect(stressNoBox).toBe(stressPlan)
    expect(elapsedNoBoxMs).toBeLessThan(10)

    // Even WITH 50 explicit MaskBoxes: pre-scan short-circuit stays O(N) (never O(N*M))
    const manyBoxes = Array.from({ length: 50 }, (_, idx) => ({
      x: idx * 5,
      y: idx * 5,
      w: 100,
      h: 100,
      reason: 'explicit_mask' as const,
    }))
    const t1 = performance.now()
    const stressWithBoxes = redactDrawPlanForMaskBoxes(stressPlan, { 1: manyBoxes })
    const elapsedWithBoxesMs = performance.now() - t1
    expect(stressWithBoxes).toBe(stressPlan)
    expect(elapsedWithBoxesMs).toBeLessThan(20)
  })

  it('FIX-D8: Exact window-relative dp comparison eliminates IEEE 754 drift for adjacent 8dp/5dp stacked nodes and exact-bounds offset dialog containers', async () => {
    const baseTs = 1_780_960_000_000

    // Part 1: Default 390x844 viewport on 420x640 canvas — 8dp stacked pair in Window 1 + exact-bounds container in centered Window 2 dialog
    const stackedAndDialogChunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1_000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'string_table_append',
              strings: ['Continue Checkout', 'HiddenInsideMaskBox', 'dialog-secret-card'],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 10,
                      parent_id: 0,
                      kind: 'button',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: true,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 16,
                      y: 176,
                      w: 358,
                      h: 48,
                      text: { text_sid: 1, font_sp: 16, style: 0 },
                    },
                    {
                      node_id: 11,
                      parent_id: 0,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 24,
                      y: 40,
                      w: 200,
                      h: 30,
                      text: { text_sid: 2, font_sp: 14, style: 0 },
                    },
                  ],
                },
                {
                  win_id: 2,
                  win_flags: 0x01,
                  x: 32,
                  y: 128,
                  w: 326,
                  h: 400,
                  dim_alpha: 128,
                  nodes: [
                    {
                      node_id: 20,
                      parent_id: 0,
                      kind: 'container',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 0,
                      y: 48,
                      w: 64,
                      h: 48,
                      test_id_sid: 3,
                    },
                  ],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 16, y: 8, w: 358, h: 168, reason: 'explicit_mask' }],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 2,
              boxes: [{ x: 0, y: 48, w: 64, h: 48, reason: 'explicit_mask' }],
            },
          },
        ],
      },
    }

    const session1 = loadReplaySession(encodeChunk(stackedAndDialogChunk), [])
    const state1 = reconstructMobileFrameAt(session1, baseTs)!
    const rawPlan1 = buildMobileCanvasDrawPlan(state1, 420, 640)
    const redactedPlan1 = redactDrawPlanForMaskBoxes(rawPlan1, state1.maskRegions)

    const win1 = redactedPlan1.windows.find((w) => w.winId === 1)!
    const win2 = redactedPlan1.windows.find((w) => w.winId === 2)!
    const checkoutButton = win1.nodes.find((n) => n.nodeId === 10)!
    const coveredText = win1.nodes.find((n) => n.nodeId === 11)!
    const dialogContainer = win2.nodes.find((n) => n.nodeId === 20)!

    expect(checkoutButton.masked).toBe(false)
    expect(checkoutButton.text?.value).toBe('Continue Checkout')
    expect(coveredText.masked).toBe(true)
    expect(coveredText.text).toBeUndefined()
    expect(dialogContainer.masked).toBe(true)
    expect(dialogContainer.maskReason).toBe('explicit_mask')

    // Part 2: 5dp stacked pair { x: 0, y: 5, w: 390, h: 100 } + adjacent { x: 0, y: 105, w: 390, h: 40 }
    const fiveDpChunk: RtrpChunk = {
      header: { ...stackedAndDialogChunk.header },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: { type: 'string_table_append', strings: ['AdjacentUnmaskedLabelBelow'] },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [
                    {
                      node_id: 30,
                      parent_id: 0,
                      kind: 'text',
                      visible: true,
                      masked: false,
                      clipped: false,
                      clickable: false,
                      focused: false,
                      checked: false,
                      disabled: false,
                      x: 0,
                      y: 105,
                      w: 390,
                      h: 40,
                      text: { text_sid: 1, font_sp: 15, style: 0 },
                    },
                  ],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 0, y: 5, w: 390, h: 100, reason: 'explicit_mask' }],
            },
          },
        ],
      },
    }

    const session2 = loadReplaySession(encodeChunk(fiveDpChunk), [])
    const state2 = reconstructMobileFrameAt(session2, baseTs)!
    const rawPlan2 = buildMobileCanvasDrawPlan(state2, 420, 640)
    const redactedPlan2 = redactDrawPlanForMaskBoxes(rawPlan2, state2.maskRegions)
    const adjacentLabel = redactedPlan2.windows[0]!.nodes.find((n) => n.nodeId === 30)!
    expect(adjacentLabel.masked).toBe(false)
    expect(adjacentLabel.text?.value).toBe('AdjacentUnmaskedLabelBelow')

    // Verify mounted <MobileCanvasStage> renders BOTH adjacent unmasked texts via ctx.fillText without erasing them
    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session1}
            sessionTsMs={baseTs}
          />,
        )
      })
      const drawnTexts1 = spyCtx.fillText.mock.calls.map((c) => String(c[0]))
      expect(drawnTexts1).toContain('Continue Checkout')
      expect(drawnTexts1).not.toContain('HiddenInsideMaskBox')

      spyCtx.fillText.mockClear()
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={`${MOBILE_SESSION_ID}-5dp`}
            session={session2}
            sessionTsMs={baseTs}
          />,
        )
      })
      const drawnTexts2 = spyCtx.fillText.mock.calls.map((c) => String(c[0]))
      expect(drawnTexts2).toContain('AdjacentUnmaskedLabelBelow')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-P1: Moving pointer across coordinates strictly inside the same MaskBox updates tooltip position without triggering redundant canvas redraws', async () => {
    const baseTs = 1_780_970_000_000
    const maskChunk: RtrpChunk = {
      header: {
        compression: 'none',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: MOBILE_SESSION_ID,
        window_id: WINDOW_ID,
        chunk_seq: 0,
        base_ts_ms: baseTs,
        end_ts_ms: baseTs + 1_000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 300,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      payload: {
        kind: 'mobile',
        data: [
          {
            delta_ts_ms: 0,
            payload: {
              type: 'keyframe',
              windows: [
                {
                  win_id: 1,
                  win_flags: 0x08,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                  dim_alpha: 0,
                  nodes: [],
                },
              ],
            },
          },
          {
            delta_ts_ms: 0,
            payload: {
              type: 'mask_region',
              win_id: 1,
              boxes: [{ x: 20, y: 100, w: 260, h: 160, reason: 'explicit_mask' }],
            },
          },
        ],
      },
    }

    const session = loadReplaySession(encodeChunk(maskChunk), [])
    const state = reconstructMobileFrameAt(session, baseTs)!
    const plan = buildMobileCanvasDrawPlan(state, 420, 640)
    const maskRect = plan.masks[0]!.boundsPx

    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <MobileCanvasStage
            sessionId={MOBILE_SESSION_ID}
            session={session}
            sessionTsMs={baseTs}
          />,
        )
      })

      const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="mobile-replay-canvas"]')!
      expect(spyCtx.clearRect).toHaveBeenCalledTimes(1)

      // Initial hover entry into MaskBox #0 -> draws hover highlight once
      const entryX = Math.round(maskRect.x + 15)
      const entryY = Math.round(maskRect.y + 15)
      await act(async () => {
        canvas.dispatchEvent(
          new MouseEvent('mousemove', { clientX: entryX, clientY: entryY, bubbles: true }),
        )
      })

      const tooltipAfterEntry = host.querySelector<HTMLElement>('[data-testid="mask-reason-tooltip"]')
      expect(tooltipAfterEntry).not.toBeNull()
      const initialLeft = tooltipAfterEntry!.style.left
      const initialTop = tooltipAfterEntry!.style.top
      const clearRectAfterEntry = spyCtx.clearRect.mock.calls.length
      const fillRectAfterEntry = spyCtx.fillRect.mock.calls.length
      expect(clearRectAfterEntry).toBe(2)

      // Move cursor across 5 distinct positions strictly inside the SAME MaskBox
      const interiorOffsets = [
        [30, 25],
        [50, 40],
        [75, 55],
        [100, 70],
        [125, 85],
      ] as const
      let prevLeft = initialLeft
      let prevTop = initialTop
      for (const [dx, dy] of interiorOffsets) {
        const nextX = Math.round(maskRect.x + dx)
        const nextY = Math.round(maskRect.y + dy)
        await act(async () => {
          canvas.dispatchEvent(
            new MouseEvent('mousemove', { clientX: nextX, clientY: nextY, bubbles: true }),
          )
        })
        const tooltip = host.querySelector<HTMLElement>('[data-testid="mask-reason-tooltip"]')
        expect(tooltip).not.toBeNull()
        expect(tooltip!.style.left).not.toBe(prevLeft)
        expect(tooltip!.style.top).not.toBe(prevTop)
        prevLeft = tooltip!.style.left
        prevTop = tooltip!.style.top
        // Canvas MUST NOT redraw while hovering inside the same mask
        expect(spyCtx.clearRect.mock.calls.length).toBe(clearRectAfterEntry)
        expect(spyCtx.fillRect.mock.calls.length).toBe(fillRectAfterEntry)
      }

      // Leaving the mask removes tooltip and redraws canvas once to clear hover highlight
      await act(async () => {
        canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: 2, clientY: 2, bubbles: true }))
      })
      expect(host.querySelector('[data-testid="mask-reason-tooltip"]')).toBeNull()
      expect(spyCtx.clearRect.mock.calls.length).toBe(clearRectAfterEntry + 1)
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-X1 (ReplaysListView): Switching projects on Page 2 never sends Project 1 pagination cursor to Project 2', async () => {
    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Staging' }

    const p1Page1: ReplaySessionSummary = {
      session_id: WEB_SESSION_ID,
      project_id: 1,
      distinct_id: 'p1_user_page1',
      platform: 'web',
      capture_mode: 'web_rrweb_ndjson',
      start_ts_ms: 1_780_300_000_000,
      end_ts_ms: 1_780_300_045_000,
      duration_ms: 45_000,
      chunk_count: 3,
      total_bytes: 28_672,
      viewport_w: 1280,
      viewport_h: 720,
      has_full_snapshot: true,
      expires_at_ms: 1_780_900_000_000,
    }
    const p1Page2: ReplaySessionSummary = {
      ...p1Page1,
      session_id: WEB_SESSION_ID_2,
      distinct_id: 'p1_user_page2',
    }
    const p2Page1: ReplaySessionSummary = {
      ...p1Page1,
      session_id: MOBILE_SESSION_ID,
      project_id: 2,
      distinct_id: 'p2_beta_user',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
    }

    const listReplays = vi.fn(async (projectId: number, params?: { cursor?: string }) => {
      if (projectId === 1) {
        if (params?.cursor === 'P1_REPLAYS_CURSOR_PAGE2') {
          return { items: [p1Page2], has_more: false }
        }
        return {
          items: [p1Page1],
          has_more: true,
          next_cursor: 'P1_REPLAYS_CURSOR_PAGE2',
        }
      }
      return { items: [p2Page1], has_more: false }
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listReplays,
    })

    const mounted = await mountDashboard({ client, initialPath: '/replays' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(WEB_SESSION_ID)
        expect(mounted.container.textContent).toContain('Page 1')
      })

      // Paginate Project #1 to Page 2
      await clickElement(findButtonByText(mounted.container, 'Next'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(WEB_SESSION_ID_2)
        expect(mounted.container.textContent).toContain('Page 2')
      })

      // Switch to Project #2 -> MUST start at Page 1 with ZERO cross-project cursor sent to listReplays(2, ...)
      await setSelectValue(
        mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )
      await waitFor(() => {
        expect(mounted.container.textContent).toContain(MOBILE_SESSION_ID)
        expect(mounted.container.textContent).toContain('Page 1')
      })

      const project2Calls = listReplays.mock.calls.filter(([pid]) => pid === 2)
      expect(project2Calls.length).toBeGreaterThanOrEqual(1)
      expect(project2Calls.some(([, params]) => params?.cursor !== undefined)).toBe(false)
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-R1 (ReplayPlayerView): Switching projects on the same sessionId never leaks mobile metadata across pending, resolved, HTTP 500 error, and cached remount states, and revokes 100% of tile ObjectURLs', async () => {
    const SHARED_SID = '01950000-0000-7000-8000-777777777777'
    const baseTs = 1_780_980_000_000

    const projectTwo: ProjectRecord = {
      ...DEFAULT_PROJECT,
      id: 2,
      name: 'Beta Staging',
      slug: 'beta-staging',
    }
    const projectThree: ProjectRecord = {
      ...DEFAULT_PROJECT,
      id: 3,
      name: 'Gamma Sandbox',
      slug: 'gamma-sandbox',
    }

    const buildTenantMobileStream = (opts: {
      readonly platform: Platform
      readonly viewportW: number
      readonly viewportH: number
      readonly osVer: string
      readonly deviceModel: string
      readonly appVer: string
      readonly route: string
      readonly lifecycleState: LifecycleState
      readonly buttonLabel: string
      readonly tiles: readonly { readonly fmt: 'png' | 'webp'; readonly bytes: Uint8Array }[]
    }): Uint8Array => {
      const tileRecords: RtrpRecord[] = opts.tiles.map((tile, idx) => ({
        delta_ts_ms: 0,
        payload: {
          type: 'dirty_tile_frame',
          win_id: 1,
          fmt: tile.fmt,
          scale_x100: 100,
          tiles: [{ x: 16 + idx * 140, y: 200, w: 120, h: 80, data: tile.bytes }],
        },
      }))

      const records: readonly RtrpRecord[] = [
        {
          delta_ts_ms: 0,
          payload: {
            type: 'string_table_append',
            strings: [
              opts.osVer,
              opts.deviceModel,
              opts.appVer,
              opts.route,
              '/root',
              opts.buttonLabel,
            ],
          },
        },
        {
          delta_ts_ms: 0,
          payload: {
            type: 'session_meta',
            os_ver_sid: 1,
            device_model_sid: 2,
            app_ver_sid: 3,
            total_ram_mb: 6144,
            device_flags: 0,
            mask_policy: 1,
            clock_skew_hint_ms: 0,
          },
        },
        {
          delta_ts_ms: 0,
          payload: {
            type: 'navigation_event',
            route_sid: 4,
            prev_route_sid: 5,
            nav_type: 'push',
          },
        },
        {
          delta_ts_ms: 0,
          payload: {
            type: 'lifecycle_event',
            state: opts.lifecycleState,
            dropped_count: 0,
          },
        },
        {
          delta_ts_ms: 0,
          payload: {
            type: 'keyframe',
            windows: [
              {
                win_id: 1,
                win_flags: 0x08,
                x: 0,
                y: 0,
                w: opts.viewportW,
                h: opts.viewportH,
                dim_alpha: 0,
                nodes: [
                  {
                    node_id: 10,
                    parent_id: 0,
                    kind: 'button',
                    visible: true,
                    masked: false,
                    clipped: false,
                    clickable: true,
                    focused: false,
                    checked: false,
                    disabled: false,
                    x: 20,
                    y: 80,
                    w: opts.viewportW - 40,
                    h: 56,
                    bg_rgba: 0x2563ebff,
                    fg_rgba: 0xffffffff,
                    text: { text_sid: 6, font_sp: 16, style: 0 },
                  },
                ],
              },
            ],
          },
        },
        ...tileRecords,
        {
          delta_ts_ms: 5_000,
          payload: {
            type: 'touch_event',
            phase: 'tap',
            pointer_id: 1,
            x_dp: 120,
            y_dp: 108,
            target_node_id: 10,
          },
        },
      ]

      const chunk: RtrpChunk = {
        header: {
          compression: 'none',
          capture_mode: 'mobile_wireframe_tiles',
          has_crc32: true,
          is_final: true,
          has_full_snapshot: true,
          session_id: SHARED_SID,
          window_id: WINDOW_ID,
          chunk_seq: 0,
          base_ts_ms: baseTs,
          end_ts_ms: baseTs + 5_000,
          platform: opts.platform,
          viewport_w: opts.viewportW,
          viewport_h: opts.viewportH,
          density_x100: 300,
          orientation: 'portrait',
          sdk_ver: '0.1.0',
          extensions: new Uint8Array(0),
        },
        payload: {
          kind: 'mobile',
          data: records,
        },
      }
      return encodeChunk(chunk)
    }

    const p1Stream = buildTenantMobileStream({
      platform: 'android',
      viewportW: 412,
      viewportH: 915,
      osVer: 'Android 14',
      deviceModel: 'Pixel P1 Confidential',
      appVer: '1.0.0',
      route: '/p1-secret-vault',
      lifecycleState: 'foreground',
      buttonLabel: 'Open P1 Vault',
      tiles: [
        { fmt: 'png', bytes: new Uint8Array([...TINY_PNG_BYTES, 0x11]) },
        { fmt: 'webp', bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x22]) },
      ],
    })

    const p2Stream = buildTenantMobileStream({
      platform: 'ios',
      viewportW: 390,
      viewportH: 844,
      osVer: 'iOS 17.5',
      deviceModel: 'iPhone 15 Pro',
      appVer: '2.4.0',
      route: '/p2-billing',
      lifecycleState: 'resumed',
      buttonLabel: 'Open P2 Billing',
      tiles: [{ fmt: 'webp', bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x33]) }],
    })

    const p1Meta = makeReplayMeta({
      session_id: SHARED_SID,
      project_id: 1,
      distinct_id: 'p1_secret_user',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 5_000,
      duration_ms: 5_000,
      chunk_count: 1,
      total_bytes: p1Stream.byteLength,
      viewport_w: 412,
      viewport_h: 915,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })
    const p2Meta = makeReplayMeta({
      session_id: SHARED_SID,
      project_id: 2,
      distinct_id: 'p2_user',
      platform: 'ios',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 5_000,
      duration_ms: 5_000,
      chunk_count: 1,
      total_bytes: p2Stream.byteLength,
      viewport_w: 390,
      viewport_h: 844,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })
    const p3Meta = makeReplayMeta({
      session_id: SHARED_SID,
      project_id: 3,
      distinct_id: 'p3_error_user',
      platform: 'android',
      capture_mode: 'mobile_wireframe_tiles',
      start_ts_ms: baseTs,
      end_ts_ms: baseTs + 5_000,
      duration_ms: 5_000,
      chunk_count: 1,
      total_bytes: 2048,
      viewport_w: 360,
      viewport_h: 800,
      has_full_snapshot: true,
      expires_at_ms: baseTs + 604_800_000,
    })

    let resolveP2Stream!: (bytes: Uint8Array) => void
    const p2StreamDeferred = new Promise<Uint8Array>((resolve) => {
      resolveP2Stream = resolve
    })

    const spyCtx = createSpyCanvas2DContext()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((contextId: string) =>
      contextId === '2d' ? (spyCtx as unknown as CanvasRenderingContext2D) : null,
    )

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:fix-r1-tile-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })

    const createdImages: HTMLImageElement[] = []
    const NativeImage = globalThis.Image
    vi.spyOn(globalThis, 'Image').mockImplementation(function MockImage() {
      const img = new NativeImage()
      createdImages.push(img)
      return img
    } as unknown as typeof Image)

    const consoleErrorCalls: string[] = []
    const originalConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args.map((a) => String(a)).join(' '))
      originalConsoleError(...args)
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({
        projects: [DEFAULT_PROJECT, projectTwo, projectThree],
      })),
      getReplayMeta: vi.fn(async (projectId: number) => {
        if (projectId === 1) return p1Meta
        if (projectId === 2) return p2Meta
        return p3Meta
      }),
      getReplayStream: vi.fn(async (projectId: number) => {
        if (projectId === 1) return p1Stream
        if (projectId === 2) return p2StreamDeferred
        throw new ApiError({
          status: 500,
          code: 'internal_error',
          message: 'Upstream object store unavailable',
        })
      }),
      getReplayEvents: vi.fn(async (_projectId: number, sid: string): Promise<ReplayEventsResponse> => ({
        session_id: sid,
        events: [],
      })),
    })

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: 10_000,
          retry: false,
          refetchOnWindowFocus: false,
        },
      },
    })

    const mounted = await mountDashboard({
      client,
      initialPath: `/replays/${SHARED_SID}`,
      queryClient,
    })
    try {
      // 1. Project #1 renders all P1 mobile metadata and creates PNG + WebP tile ObjectURLs
      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="mobile-replay-canvas"]')).not.toBeNull()
        const stripText =
          mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
        expect(stripText).toContain('412 × 915')
        expect(stripText).toContain('Distinct ID: p1_secret_user')
        expect(stripText).toContain('Device: Pixel P1 Confidential (Android 14)')
        expect(stripText).toContain('App: 1.0.0')
        expect(stripText).toContain('Route: /p1-secret-vault')
        expect(stripText).toContain('Lifecycle: foreground')
        expect(createdUrls).toHaveLength(2)
      })
      expect(revokedUrls).toHaveLength(0)

      // Mutate local P1 controls so we also prove synchronous keyed reset on project switch
      await clickElement(findButtonByText(mounted.container, '4x'))
      expect(findButtonByText(mounted.container, '4x').getAttribute('aria-pressed')).toBe('true')
      const p1RawCheckbox = mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      await clickElement(p1RawCheckbox)
      expect(p1RawCheckbox.checked).toBe(true)

      // 2. Switch to Project #2 (same SHARED_SID; P2 /meta resolves immediately, P2 /stream pending)
      const switcher = mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!
      await setSelectValue(switcher, '2')

      await waitFor(() => {
        const stripText =
          mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
        expect(stripText).toContain('390 × 844')
        expect(stripText).toContain('Distinct ID: p2_user')
        expect(mounted.container.textContent).toContain(
          'Loading session metadata, RTRP stream, and product events',
        )
      })

      // ZERO leakage of Project #1 confidential mobile metadata while Project #2 stream is pending
      const p2PendingStripText =
        mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
      expect(p2PendingStripText).not.toContain('Pixel P1 Confidential')
      expect(p2PendingStripText).not.toContain('Android 14')
      expect(p2PendingStripText).not.toContain('1.0.0')
      expect(p2PendingStripText).not.toContain('/p1-secret-vault')
      expect(p2PendingStripText).not.toContain('Lifecycle: foreground')
      expect(p2PendingStripText).not.toContain('Device:')
      expect(p2PendingStripText).not.toContain('Route:')
      expect(p2PendingStripText).not.toContain('Lifecycle:')

      // Project #1 tile ObjectURLs MUST be 100% revoked immediately when switching away from Project #1
      expect(revokedUrls).toEqual(createdUrls)
      expect(createdImages).toHaveLength(2)
      for (const img of createdImages) {
        expect(img.onload).toBeNull()
        expect(img.onerror).toBeNull()
      }

      // 3. Resolve Project #2 /stream -> P2 mobile metadata renders cleanly with zero P1 strings
      await act(async () => {
        resolveP2Stream(p2Stream)
      })

      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="mobile-replay-canvas"]')).not.toBeNull()
        const stripText =
          mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
        expect(stripText).toContain('390 × 844')
        expect(stripText).toContain('Distinct ID: p2_user')
        expect(stripText).toContain('Device: iPhone 15 Pro (iOS 17.5)')
        expect(stripText).toContain('App: 2.4.0')
        expect(stripText).toContain('Route: /p2-billing')
        expect(stripText).toContain('Lifecycle: resumed')
        expect(createdUrls).toHaveLength(3)
      })

      const p2ResolvedStripText =
        mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
      expect(p2ResolvedStripText).not.toContain('Pixel P1 Confidential')
      expect(p2ResolvedStripText).not.toContain('1.0.0')
      expect(p2ResolvedStripText).not.toContain('/p1-secret-vault')
      expect(p2ResolvedStripText).not.toContain('Lifecycle: foreground')
      expect(findButtonByText(mounted.container, '1x').getAttribute('aria-pressed')).toBe('true')
      expect(findButtonByText(mounted.container, '4x').getAttribute('aria-pressed')).toBe('false')
      const p2RawCheckbox = mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(p2RawCheckbox.checked).toBe(false)

      // 4. Switch to Project #3 (same SHARED_SID; P3 /meta 200 OK, P3 /stream rejects HTTP 500)
      await setSelectValue(switcher, '3')

      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Failed to load session replay')
        expect(mounted.container.textContent).toContain('Upstream object store unavailable')
        const stripText =
          mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
        expect(stripText).toContain('360 × 800')
        expect(stripText).toContain('Distinct ID: p3_error_user')
      })

      const p3ErrorStripText =
        mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
      expect(p3ErrorStripText).not.toContain('Pixel P1 Confidential')
      expect(p3ErrorStripText).not.toContain('1.0.0')
      expect(p3ErrorStripText).not.toContain('/p1-secret-vault')
      expect(p3ErrorStripText).not.toContain('Lifecycle: foreground')
      expect(p3ErrorStripText).not.toContain('iPhone 15 Pro')
      expect(p3ErrorStripText).not.toContain('2.4.0')
      expect(p3ErrorStripText).not.toContain('/p2-billing')
      expect(p3ErrorStripText).not.toContain('Lifecycle: resumed')
      expect(p3ErrorStripText).not.toContain('Device:')
      expect(p3ErrorStripText).not.toContain('Route:')
      expect(p3ErrorStripText).not.toContain('Lifecycle:')

      // Project #2 tile ObjectURL MUST also be 100% revoked when switching to Project #3
      expect(revokedUrls).toEqual(createdUrls)

      // 5. Switch back to Project #1 on SHARED_SID -> cached queries remount cleanly & reset playback
      await setSelectValue(switcher, '1')

      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="mobile-replay-canvas"]')).not.toBeNull()
        const stripText =
          mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
        expect(stripText).toContain('412 × 915')
        expect(stripText).toContain('Distinct ID: p1_secret_user')
        expect(stripText).toContain('Device: Pixel P1 Confidential (Android 14)')
        expect(stripText).toContain('App: 1.0.0')
        expect(stripText).toContain('Route: /p1-secret-vault')
        expect(stripText).toContain('Lifecycle: foreground')
        expect(createdUrls).toHaveLength(5)
      })

      const p1ReturnStripText =
        mounted.container.querySelector('[data-testid="replay-metadata-strip"]')?.textContent ?? ''
      expect(p1ReturnStripText).not.toContain('p2_user')
      expect(p1ReturnStripText).not.toContain('iPhone 15 Pro')
      expect(p1ReturnStripText).not.toContain('/p2-billing')
      expect(p1ReturnStripText).not.toContain('p3_error_user')

      // Playback controls reset cleanly and play/pause toggle remains functional
      expect(findButtonByText(mounted.container, '1x').getAttribute('aria-pressed')).toBe('true')
      expect(
        mounted.container.querySelector('[data-testid="replay-time-readout"]')?.textContent ?? '',
      ).toContain('0 ms / 5.0 s')
      const returnRawCheckbox =
        mounted.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(returnRawCheckbox.checked).toBe(false)

      await clickElement(findButtonByText(mounted.container, 'Play'))
      expect(
        mounted.container.querySelector('button[aria-label="Pause replay"]'),
      ).not.toBeNull()
      await clickElement(findButtonByText(mounted.container, 'Pause'))
      expect(
        mounted.container.querySelector('button[aria-label="Play replay"]'),
      ).not.toBeNull()
    } finally {
      await mounted.unmount()
    }

    // 100% tile ObjectURL revocation across all created URLs (0 leaks)
    expect(createdUrls).toHaveLength(5)
    expect(revokedUrls).toEqual(createdUrls)
    for (const img of createdImages) {
      expect(img.onload).toBeNull()
      expect(img.onerror).toBeNull()
    }

    // Zero React act(...) warnings or unexpected console.error output
    expect(consoleErrorCalls).toEqual([])
  })
})
