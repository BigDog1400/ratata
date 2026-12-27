/*
 * Contract — Unified Replay Session Loader, Playback State Machine & Web Replayer Plan
 *
 * Owns:
 *   - src/replay/session-loader.ts
 *   - src/replay/playback-controller.ts
 *   - src/replay/web-replayer-plan.ts
 *
 * Laws verified:
 *   1. replay-session-loader-and-web-plan: loadReplaySession decodes RTRP streams (web, mobile,
 *      empty) with deduplication, bridges EventRecord -> ProductAnalyticsEvent, preserves
 *      reconstructMobileFrameAt WeakMap fast-path semantics, and aligns with
 *      evaluateWebReplayerMount, buildRrwebReplayerConfig, and computeWebReplayScale.
 *   2. playback-controller-state-machine: createPlaybackState, playPlayback (including restart
 *      from end), pausePlayback, togglePlayback, setPlaybackSpeed, setSkipInactive (preserving
 *      sessionTsMs), seekPlaybackTime, seekSessionTimestamp, seekToProductEvent, advancePlayback
 *      (speed scaling + auto-pause at end), and findActiveTimelineItemIndex match an independent
 *      reference state machine over arbitrary command sequences.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  RtrpError,
  encodeChunk,
  mapPlaybackTime,
  mapSessionTsToPlaybackTime,
  seekToEvent,
} from '@ratata/replay-protocol'
import type { RtrpChunk, UnifiedTimeline } from '@ratata/replay-protocol'
import type { EventRecord } from '../src/api/types.js'
import {
  PLAYBACK_SPEEDS,
  advancePlayback,
  createPlaybackState,
  findActiveTimelineItemIndex,
  pausePlayback,
  playPlayback,
  seekPlaybackTime,
  seekSessionTimestamp,
  seekToProductEvent,
  setPlaybackSpeed,
  setSkipInactive,
  togglePlayback,
} from '../src/replay/playback-controller.js'
import type { PlaybackSpeed } from '../src/replay/playback-controller.js'
import {
  eventRecordToProductAnalyticsEvent,
  loadReplaySession,
  reconstructMobileFrameAt,
} from '../src/replay/session-loader.js'
import {
  buildRrwebReplayerConfig,
  computeWebReplayScale,
  evaluateWebReplayerMount,
} from '../src/replay/web-replayer-plan.js'

const SESSION_UUID = '01941234-5678-7abc-8def-0123456789ab'
const WINDOW_UUID = '01941234-5678-7abc-8def-abcdef012345'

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

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function makeEventRecord(uuid: string, event: string, tsMs: number, seq: number): EventRecord {
  return {
    uuid,
    project_id: 1,
    event,
    distinct_id: 'u1',
    timestamp: new Date(tsMs).toISOString(),
    ts_ms: tsMs,
    seq,
    session_id: SESSION_UUID,
    properties: { source: 'test' },
    groups: {},
  }
}

function makeWebChunk(
  seq: number,
  baseTs: number,
  endTs: number,
  events: readonly Record<string, unknown>[],
): RtrpChunk {
  return {
    header: {
      compression: 'none',
      capture_mode: 'web_rrweb_ndjson',
      has_crc32: true,
      is_final: true,
      has_full_snapshot: seq === 0,
      session_id: SESSION_UUID,
      window_id: WINDOW_UUID,
      chunk_seq: seq,
      base_ts_ms: baseTs,
      end_ts_ms: endTs,
      platform: 'web',
      viewport_w: 1280,
      viewport_h: 720,
      density_x100: 100,
      orientation: 'landscape_left',
      sdk_ver: '0.1.0',
      extensions: new Uint8Array(0),
    },
    payload: {
      kind: 'web_rrweb_ndjson',
      data: events.map((e) => JSON.stringify(e)),
    },
  }
}

function makeMobileChunk(seq: number, baseTs: number, endTs: number): RtrpChunk {
  return {
    header: {
      compression: 'none',
      capture_mode: 'mobile_wireframe',
      has_crc32: true,
      is_final: true,
      has_full_snapshot: seq === 0,
      session_id: SESSION_UUID,
      window_id: WINDOW_UUID,
      chunk_seq: seq,
      base_ts_ms: baseTs,
      end_ts_ms: endTs,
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
                win_flags: 0,
                x: 0,
                y: 0,
                w: 390,
                h: 844,
                dim_alpha: 0,
                nodes: [
                  {
                    node_id: 10 + seq,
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
                    y: 40,
                    w: 120,
                    h: 44,
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  }
}

// ---------------------------------------------------------------------------
// Property 1: Session Loader + Web Replayer Plan
// ---------------------------------------------------------------------------

interface LoaderAndWebPlanCase {
  readonly modeKind:
    | 'empty'
    | 'web_one'
    | 'web_two'
    | 'mobile_dup'
    | 'mixed_same_seq_web_first'
    | 'mixed_same_seq_mobile_first'
  readonly omitConfigOpts: boolean
  readonly speed: number | undefined
  readonly skipInactive: boolean | undefined
  readonly hasRoot: boolean
  readonly containerW: number
  readonly containerH: number
  readonly iframeW: number
  readonly iframeH: number
}

const dimArb = fc.oneof(
  fc.integer({ min: -10, max: 2000 }),
  fc.constantFrom(0, Number.NaN, Number.POSITIVE_INFINITY),
)

const loaderCaseArb: fc.Arbitrary<LoaderAndWebPlanCase> = fc.record({
  modeKind: fc.constantFrom(
    'empty',
    'web_one',
    'web_two',
    'mobile_dup',
    'mixed_same_seq_web_first',
    'mixed_same_seq_mobile_first',
  ),
  omitConfigOpts: fc.boolean(),
  speed: fc.oneof(
    fc.constant(undefined),
    fc.double({ min: -10, max: 16, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(-5, 0, 0.5, 1, 2, 8, Number.NaN, Number.POSITIVE_INFINITY),
  ),
  skipInactive: fc.constantFrom(undefined, false, true),
  hasRoot: fc.boolean(),
  containerW: dimArb,
  containerH: dimArb,
  iframeW: dimArb,
  iframeH: dimArb,
})

function refLoaderWebModel(c: LoaderAndWebPlanCase) {
  const validSpeed =
    !c.omitConfigOpts && c.speed !== undefined && Number.isFinite(c.speed) && c.speed > 0
      ? c.speed
      : 1
  const config = {
    speed: validSpeed,
    skipInactive: !c.omitConfigOpts && c.skipInactive === true,
    hasRoot: !c.omitConfigOpts && c.hasRoot,
    UNSAFE_replayCanvas: false,
    showWarning: false,
    showDebug: false,
    pauseAnimation: true,
  }

  let scaleOut
  if (
    !Number.isFinite(c.containerW) ||
    !Number.isFinite(c.containerH) ||
    !Number.isFinite(c.iframeW) ||
    !Number.isFinite(c.iframeH) ||
    c.containerW <= 0 ||
    c.containerH <= 0 ||
    c.iframeW <= 0 ||
    c.iframeH <= 0
  ) {
    scaleOut = { scale: 1, offsetX: 0, offsetY: 0, scaledW: 0, scaledH: 0 }
  } else {
    const scale = Math.min(c.containerW / c.iframeW, c.containerH / c.iframeH)
    const scaledW = c.iframeW * scale
    const scaledH = c.iframeH * scale
    scaleOut = {
      scale,
      offsetX: (c.containerW - scaledW) / 2,
      offsetY: (c.containerH - scaledH) / 2,
      scaledW,
      scaledH,
    }
  }

  if (
    c.modeKind === 'mixed_same_seq_web_first' ||
    c.modeKind === 'mixed_same_seq_mobile_first'
  ) {
    return {
      ok: true as const,
      value: {
        loadErrorCode: 'payload_mode_mismatch',
        mode: null,
        chunkCount: 0,
        canMount: false,
        dedupedCount: 0,
        durationMs: 0,
        activeDurationMs: 0,
        frame1Ts: null,
        frame2Ts: null,
        frame2WinCount: null,
        mountStatus: null,
        config,
        scaleOut,
        mappedEventOk: true,
      },
    }
  }

  const mode = c.modeKind === 'empty' ? 'empty' : c.modeKind === 'mobile_dup' ? 'mobile' : 'web'
  const canMount = c.modeKind === 'web_two'
  const mountReason =
    mode !== 'web' ? 'not_web_mode' : canMount ? 'ready' : 'insufficient_events'
  const eventCount = c.modeKind === 'web_two' ? 2 : c.modeKind === 'web_one' ? 1 : 0
  const chunkCount = c.modeKind === 'empty' ? 0 : c.modeKind === 'mobile_dup' ? 2 : 1
  const dedupedCount = c.modeKind === 'mobile_dup' ? 1 : 0
  const durationMs = c.modeKind === 'empty' ? 0 : c.modeKind === 'mobile_dup' ? 2000 : 1000
  const activeDurationMs = durationMs

  return {
    ok: true as const,
    value: {
      loadErrorCode: null,
      mode,
      chunkCount,
      canMount,
      dedupedCount,
      durationMs,
      activeDurationMs,
      frame1Ts: mode === 'mobile' ? 1500 : null,
      frame2Ts: mode === 'mobile' ? 2500 : null,
      frame2WinCount: mode === 'mobile' ? 1 : null,
      mountStatus: { canMount, reason: mountReason, eventCount },
      config,
      scaleOut,
      mappedEventOk: true,
    },
  }
}

const CONSTRUCTED_LOADER_CASES: readonly {
  readonly name: string
  readonly value: LoaderAndWebPlanCase
}[] = [
  {
    name: 'web-ready-scaled',
    value: {
      modeKind: 'web_two',
      omitConfigOpts: false,
      speed: 2,
      skipInactive: true,
      hasRoot: true,
      containerW: 800,
      containerH: 600,
      iframeW: 1600,
      iframeH: 800,
    },
  },
  {
    name: 'web-insufficient-events',
    value: {
      modeKind: 'web_one',
      omitConfigOpts: true,
      speed: 0,
      skipInactive: false,
      hasRoot: false,
      containerW: 0,
      containerH: 600,
      iframeW: 1280,
      iframeH: 720,
    },
  },
  {
    name: 'mobile-deduped-session',
    value: {
      modeKind: 'mobile_dup',
      omitConfigOpts: false,
      speed: undefined,
      skipInactive: undefined,
      hasRoot: false,
      containerW: 600,
      containerH: 900,
      iframeW: 390,
      iframeH: 844,
    },
  },
  {
    name: 'empty-stream-session',
    value: {
      modeKind: 'empty',
      omitConfigOpts: false,
      speed: -5,
      skipInactive: true,
      hasRoot: false,
      containerW: 400,
      containerH: 400,
      iframeW: 400,
      iframeH: 0,
    },
  },
  {
    name: 'zero-container-height',
    value: {
      modeKind: 'empty',
      omitConfigOpts: true,
      speed: 1,
      skipInactive: false,
      hasRoot: false,
      containerW: 800,
      containerH: 0,
      iframeW: 1280,
      iframeH: 720,
    },
  },
  {
    name: 'zero-iframe-width',
    value: {
      modeKind: 'empty',
      omitConfigOpts: true,
      speed: 1,
      skipInactive: false,
      hasRoot: false,
      containerW: 800,
      containerH: 600,
      iframeW: 0,
      iframeH: 720,
    },
  },
  {
    name: 'mixed-same-seq-web-first',
    value: {
      modeKind: 'mixed_same_seq_web_first',
      omitConfigOpts: true,
      speed: 1,
      skipInactive: false,
      hasRoot: false,
      containerW: 800,
      containerH: 600,
      iframeW: 800,
      iframeH: 600,
    },
  },
  {
    name: 'mixed-same-seq-mobile-first',
    value: {
      modeKind: 'mixed_same_seq_mobile_first',
      omitConfigOpts: true,
      speed: 1,
      skipInactive: false,
      hasRoot: false,
      containerW: 800,
      containerH: 600,
      iframeW: 800,
      iframeH: 600,
    },
  },
]

oracleProperty({
  id: 'replay-session-loader-and-web-plan',
  owns: ['src/replay/session-loader.ts', 'src/replay/web-replayer-plan.ts'],
  law: {
    statement:
      'loadReplaySession decodes & deduplicates RTRP streams for web/mobile/empty sessions, rejects mixed-mode streams even on colliding chunk_seq regardless of order, reconstructs mobile frames only in mobile mode, and web-replayer-plan enforces UNSAFE_replayCanvas=false, mount eligibility, and aspect-preserving scaling.',
    authority: 'PROJECT.md §25 + M6-A Unified Replay Player specification',
    limits: 'Uses real @ratata/replay-protocol RTRP v1 binary encoding/decoding.',
  },
  histories: {
    arbitrary: loaderCaseArb,
    runs: 60,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: CONSTRUCTED_LOADER_CASES.map((entry) => ({
      name: entry.name,
      enters: [
        entry.value.modeKind === 'empty'
          ? 'mode-empty'
          : entry.value.modeKind === 'web_one'
            ? 'mode-web-one'
            : entry.value.modeKind === 'web_two'
              ? 'mode-web-two'
              : entry.value.modeKind === 'mobile_dup'
                ? 'mode-mobile'
                : 'mode-mixed-error',
      ],
      build: () => entry.value,
    })),
    states: ['mode-empty', 'mode-web-one', 'mode-web-two', 'mode-mobile', 'mode-mixed-error'],
  },
  label: (c) => `${c.modeKind}:${String(c.speed)}`,
  reached: (c) => {
    if (c.modeKind === 'empty') return ['mode-empty']
    if (c.modeKind === 'web_one') return ['mode-web-one']
    if (c.modeKind === 'web_two') return ['mode-web-two']
    if (c.modeKind === 'mobile_dup') return ['mode-mobile']
    return ['mode-mixed-error']
  },
  model: (c) => refLoaderWebModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const ev = makeEventRecord('ev-1', 'button_click', 1500, 1)
        const mapped = eventRecordToProductAnalyticsEvent(ev)
        const mappedEventOk =
          mapped.uuid === ev.uuid &&
          mapped.event === ev.event &&
          mapped.tsMs === ev.ts_ms &&
          mapped.seq === ev.seq &&
          mapped.properties === ev.properties

        const rootMarker = { tag: 'div' }
        const cfg = c.omitConfigOpts
          ? buildRrwebReplayerConfig()
          : buildRrwebReplayerConfig({
              speed: c.speed,
              skipInactive: c.skipInactive,
              ...(c.hasRoot ? { root: rootMarker } : {}),
            })
        const scaleOut = computeWebReplayScale(c.containerW, c.containerH, c.iframeW, c.iframeH)
        const configSummary = {
          speed: cfg.speed,
          skipInactive: cfg.skipInactive,
          hasRoot: cfg.root === rootMarker,
          UNSAFE_replayCanvas: cfg.UNSAFE_replayCanvas,
          showWarning: cfg.showWarning,
          showDebug: cfg.showDebug,
          pauseAnimation: cfg.pauseAnimation,
        }

        let streamBytes: Uint8Array
        if (c.modeKind === 'empty') {
          streamBytes = new Uint8Array(0)
        } else if (c.modeKind === 'web_one') {
          streamBytes = encodeChunk(
            makeWebChunk(0, 1000, 2000, [{ type: 2, timestamp: 1000, data: {} }]),
          )
        } else if (c.modeKind === 'web_two') {
          streamBytes = encodeChunk(
            makeWebChunk(0, 1000, 2000, [
              { type: 2, timestamp: 1000, data: {} },
              { type: 3, timestamp: 2000, data: {} },
            ]),
          )
        } else if (c.modeKind === 'mobile_dup') {
          const m0 = encodeChunk(makeMobileChunk(0, 1000, 2000))
          const m1 = encodeChunk(makeMobileChunk(1, 2000, 3000))
          streamBytes = concatBytes([m0, m0, m1])
        } else {
          const w0 = encodeChunk(
            makeWebChunk(0, 1000, 2000, [{ type: 2, timestamp: 1000, data: {} }]),
          )
          const m0 = encodeChunk(makeMobileChunk(0, 1000, 2000))
          streamBytes =
            c.modeKind === 'mixed_same_seq_web_first'
              ? concatBytes([w0, m0])
              : concatBytes([m0, w0])
        }

        try {
          const session = loadReplaySession(streamBytes, [ev])
          const frame1 = reconstructMobileFrameAt(session, 1500)
          const frame2 = reconstructMobileFrameAt(session, 2500, frame1 ?? undefined)
          const mountStatus = evaluateWebReplayerMount(session.timeline)

          return {
            loadErrorCode: null,
            mode: session.mode,
            chunkCount: session.chunks.length,
            canMount: session.canMountRrwebReplayer,
            dedupedCount: session.deduplicatedChunkCount,
            durationMs: session.durationMs,
            activeDurationMs: session.activeDurationMs,
            frame1Ts: frame1 === null ? null : frame1.tsMs,
            frame2Ts: frame2 === null ? null : frame2.tsMs,
            frame2WinCount: frame2 === null ? null : frame2.windows.length,
            mountStatus,
            config: configSummary,
            scaleOut,
            mappedEventOk,
          }
        } catch (err) {
          return {
            loadErrorCode: err instanceof RtrpError ? err.code : 'unexpected_error',
            mode: null,
            chunkCount: 0,
            canMount: false,
            dedupedCount: 0,
            durationMs: 0,
            activeDurationMs: 0,
            frame1Ts: null,
            frame2Ts: null,
            frame2WinCount: null,
            mountStatus: null,
            config: configSummary,
            scaleOut,
            mappedEventOk,
          }
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'replay-session-loader-and-web-plan', getObs(trace, 'result'), expected) ??
    pass,
  calibrations: [
    {
      name: 'unsafe-canvas-enabled',
      law: 'replay-session-loader-and-web-plan',
      history: { constructed: 'web-ready-scaled' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    config: {
                      ...((obs.value as { value: { config: Record<string, unknown> } }).value.config),
                      UNSAFE_replayCanvas: true,
                    },
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: Playback Controller State Machine
// ---------------------------------------------------------------------------

type PlaybackOp =
  | { readonly kind: 'play' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'toggle' }
  | { readonly kind: 'speed'; readonly speed: PlaybackSpeed }
  | { readonly kind: 'skip'; readonly skipInactive: boolean }
  | { readonly kind: 'seekTime'; readonly ms: number }
  | { readonly kind: 'seekTs'; readonly tsMs: number }
  | { readonly kind: 'seekEvent'; readonly uuid: string }
  | { readonly kind: 'advance'; readonly deltaMs: number }

const playbackOpArb: fc.Arbitrary<PlaybackOp> = fc.oneof(
  fc.record({ kind: fc.constant('play' as const) }),
  fc.record({ kind: fc.constant('pause' as const) }),
  fc.record({ kind: fc.constant('toggle' as const) }),
  fc.record({
    kind: fc.constant('speed' as const),
    speed: fc.constantFrom(...PLAYBACK_SPEEDS),
  }),
  fc.record({
    kind: fc.constant('skip' as const),
    skipInactive: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('seekTime' as const),
    ms: fc.oneof(fc.integer({ min: -5000, max: 35_000 }), fc.constant(Number.NaN)),
  }),
  fc.record({
    kind: fc.constant('seekTs' as const),
    tsMs: fc.oneof(
      fc.integer({ min: 0, max: 40_000 }),
      fc.constantFrom(1_500, 21_000, 24_500, Number.NaN),
    ),
  }),
  fc.record({
    kind: fc.constant('seekEvent' as const),
    uuid: fc.constantFrom('ev-start', 'ev-mid', 'ev-end', 'ev-missing'),
  }),
  fc.record({
    kind: fc.constant('advance' as const),
    deltaMs: fc.oneof(fc.integer({ min: -100, max: 50_000 }), fc.constant(Number.NaN)),
  }),
)

function buildSampleTimeline(): UnifiedTimeline {
  const bytes = concatBytes([
    encodeChunk(makeMobileChunk(0, 1_000, 3_000)),
    encodeChunk(makeMobileChunk(1, 20_000, 25_000)),
  ])
  const events: readonly EventRecord[] = [
    makeEventRecord('ev-start', 'screen_view', 1_500, 1),
    makeEventRecord('ev-mid', 'tap_cta', 21_000, 2),
    makeEventRecord('ev-end', 'checkout', 24_500, 3),
  ]
  return loadReplaySession(bytes, events, { inactivityThresholdMs: 5_000 }).timeline
}

function refLinearActiveIndex(timeline: UnifiedTimeline, tsMs: number): number {
  if (!Number.isFinite(tsMs)) return -1
  let idx = -1
  for (let i = 0; i < timeline.items.length; i++) {
    if (timeline.items[i]!.tsMs <= tsMs) idx = i
  }
  return idx
}

// Note: sample timeline has durationMs = 24_000 (1_000..25_000), so seeking to 20_000 and advancing 4_000 lands on EXACT end!
const CONSTRUCTED_PLAYBACK_SEQS: readonly (readonly PlaybackOp[])[] = [
  [
    { kind: 'play' },
    { kind: 'speed', speed: 1 },
    { kind: 'seekTs', tsMs: 21_000 }, // exact item timestamp!
    { kind: 'seekTime', ms: 20_000 },
    { kind: 'advance', deltaMs: 4_000 }, // exact landing on durationMs (24_000)!
    { kind: 'play' }, // restart from end!
    { kind: 'speed', speed: 4 },
    { kind: 'advance', deltaMs: 0 },
    { kind: 'advance', deltaMs: Number.NaN },
    { kind: 'advance', deltaMs: 2_000 },
    { kind: 'skip', skipInactive: true },
    { kind: 'seekEvent', uuid: 'ev-mid' },
    { kind: 'seekEvent', uuid: 'ev-missing' },
    { kind: 'advance', deltaMs: 50_000 },
    { kind: 'toggle' },
    { kind: 'toggle' },
    { kind: 'seekTime', ms: Number.NaN },
    { kind: 'seekTs', tsMs: Number.NaN },
    { kind: 'pause' },
  ],
]

oracleProperty({
  id: 'playback-controller-state-machine',
  owns: ['src/replay/playback-controller.ts'],
  law: {
    statement:
      'Playback controller transitions preserve bounded playback/session timestamps, exact skip-inactivity remapping, restart-from-end on play, auto-pause at end, speed scaling, and binary-search activeTimelineItemIndex equal to linear scan.',
    authority: 'PROJECT.md §25 + M6-A Replay Player specification',
    limits: 'Verified on a multi-gap timeline built from real RTRP chunks and product events.',
  },
  histories: {
    arbitrary: fc.array(playbackOpArb, { minLength: 1, maxLength: 20 }),
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: CONSTRUCTED_PLAYBACK_SEQS.map((ops) => ({
      name: `playback-ops:${ops.length}`,
      enters: ['playing', 'paused-at-end', 'skip-inactive', 'event-seek-hit', 'event-seek-miss'],
      build: () => [...ops],
    })),
    states: ['playing', 'paused-at-end', 'skip-inactive', 'event-seek-hit', 'event-seek-miss'],
  },
  label: (ops) => `playback-ops:${ops.length}`,
  reached: (ops) => {
    const out: string[] = []
    if (ops.some((o) => o.kind === 'play' || o.kind === 'toggle')) out.push('playing')
    if (ops.some((o) => o.kind === 'skip' && o.skipInactive)) out.push('skip-inactive')
    if (ops.some((o) => o.kind === 'seekEvent' && o.uuid !== 'ev-missing')) out.push('event-seek-hit')
    if (ops.some((o) => o.kind === 'seekEvent' && o.uuid === 'ev-missing')) out.push('event-seek-miss')
    if (ops.some((o) => o.kind === 'advance' && Number.isFinite(o.deltaMs) && o.deltaMs >= 4000)) {
      out.push('paused-at-end')
    }
    return out
  },
  model: (ops) => {
    const tl = buildSampleTimeline()
    let playing = false
    let speed: PlaybackSpeed = 1
    let skipInactive = false
    let effectiveDurationMs = tl.durationMs
    let playbackTimeMs = 0
    let sessionTsMs = mapPlaybackTime(tl, 0, false)
    let activeIdx = refLinearActiveIndex(tl, sessionTsMs)

    const trace: Record<string, unknown>[] = [
      {
        playing,
        speed,
        skipInactive,
        playbackTimeMs,
        sessionTsMs,
        activeIdx,
        effectiveDurationMs,
        matchIdx: null,
      },
    ]
    for (const op of ops) {
      let matchIdx: number | null = null
      if (op.kind === 'play') {
        if (playbackTimeMs >= effectiveDurationMs) {
          playbackTimeMs = 0
          sessionTsMs = mapPlaybackTime(tl, 0, skipInactive)
          activeIdx = refLinearActiveIndex(tl, sessionTsMs)
        }
        playing = true
      } else if (op.kind === 'pause') {
        playing = false
      } else if (op.kind === 'toggle') {
        if (playing) {
          playing = false
        } else {
          if (playbackTimeMs >= effectiveDurationMs) {
            playbackTimeMs = 0
            sessionTsMs = mapPlaybackTime(tl, 0, skipInactive)
            activeIdx = refLinearActiveIndex(tl, sessionTsMs)
          }
          playing = true
        }
      } else if (op.kind === 'speed') {
        speed = op.speed
      } else if (op.kind === 'skip') {
        skipInactive = op.skipInactive
        effectiveDurationMs = skipInactive ? tl.activeDurationMs : tl.durationMs
        playbackTimeMs = mapSessionTsToPlaybackTime(tl, sessionTsMs, skipInactive)
      } else if (op.kind === 'seekTime') {
        playbackTimeMs = Number.isFinite(op.ms)
          ? Math.min(effectiveDurationMs, Math.max(0, op.ms))
          : 0
        sessionTsMs = mapPlaybackTime(tl, playbackTimeMs, skipInactive)
        activeIdx = refLinearActiveIndex(tl, sessionTsMs)
      } else if (op.kind === 'seekTs') {
        sessionTsMs = Number.isFinite(op.tsMs)
          ? Math.min(tl.endTsMs, Math.max(tl.startTsMs, op.tsMs))
          : tl.startTsMs
        playbackTimeMs = mapSessionTsToPlaybackTime(tl, sessionTsMs, skipInactive)
        activeIdx = refLinearActiveIndex(tl, sessionTsMs)
      } else if (op.kind === 'seekEvent') {
        const m = seekToEvent(tl, op.uuid, skipInactive)
        if (m === null) {
          matchIdx = -1
        } else {
          matchIdx = m.itemIndex
          playbackTimeMs = m.playbackTimeMs
          sessionTsMs = m.sessionTsMs
          activeIdx = m.itemIndex
        }
      } else {
        if (playing && Number.isFinite(op.deltaMs) && op.deltaMs > 0) {
          const next = playbackTimeMs + op.deltaMs * speed
          if (next >= effectiveDurationMs) {
            playbackTimeMs = effectiveDurationMs
            playing = false
          } else {
            playbackTimeMs = next
          }
          sessionTsMs = mapPlaybackTime(tl, playbackTimeMs, skipInactive)
          activeIdx = refLinearActiveIndex(tl, sessionTsMs)
        }
      }
      trace.push({
        playing,
        speed,
        skipInactive,
        playbackTimeMs,
        sessionTsMs,
        activeIdx,
        effectiveDurationMs,
        matchIdx,
      })
    }
    return {
      ok: true as const,
      value: {
        trace,
        customInit: {
          playing: true,
          speed: 2,
          skipInactive: true,
          effectiveDurationMs: tl.activeDurationMs,
        },
        emptyZeroDeltaPlaying: true,
        emptyIdx: -1,
        nanIdx: -1,
        infIdx: -1,
      },
    }
  },
  driver: (ops, observe) => {
    observe(
      'result',
      captureCall(() => {
        const tl = buildSampleTimeline()
        const emptyTl = loadReplaySession(new Uint8Array(0), []).timeline
        const custom = createPlaybackState(tl, { speed: 2, skipInactive: true, playing: true })
        const emptyPlaying = createPlaybackState(emptyTl, { playing: true })
        const emptyAfterZero = advancePlayback(emptyPlaying, emptyTl, 0)

        let state = createPlaybackState(tl)
        const trace: Record<string, unknown>[] = [
          {
            playing: state.playing,
            speed: state.speed,
            skipInactive: state.skipInactive,
            playbackTimeMs: state.playbackTimeMs,
            sessionTsMs: state.sessionTsMs,
            activeIdx: state.activeTimelineItemIndex,
            effectiveDurationMs: state.effectiveDurationMs,
            matchIdx: null,
          },
        ]
        for (const op of ops) {
          let matchIdx: number | null = null
          if (op.kind === 'play') {
            state = playPlayback(state, tl)
          } else if (op.kind === 'pause') {
            state = pausePlayback(state)
          } else if (op.kind === 'toggle') {
            state = togglePlayback(state, tl)
          } else if (op.kind === 'speed') {
            state = setPlaybackSpeed(state, op.speed)
          } else if (op.kind === 'skip') {
            state = setSkipInactive(state, tl, op.skipInactive)
          } else if (op.kind === 'seekTime') {
            state = seekPlaybackTime(state, tl, op.ms)
          } else if (op.kind === 'seekTs') {
            state = seekSessionTimestamp(state, tl, op.tsMs)
          } else if (op.kind === 'seekEvent') {
            const res = seekToProductEvent(state, tl, op.uuid)
            if (res === null) {
              matchIdx = -1
            } else {
              matchIdx = res.match.itemIndex
              state = res.state
            }
          } else {
            state = advancePlayback(state, tl, op.deltaMs)
          }
          trace.push({
            playing: state.playing,
            speed: state.speed,
            skipInactive: state.skipInactive,
            playbackTimeMs: state.playbackTimeMs,
            sessionTsMs: state.sessionTsMs,
            activeIdx: state.activeTimelineItemIndex,
            effectiveDurationMs: state.effectiveDurationMs,
            matchIdx,
          })
        }
        return {
          trace,
          customInit: {
            playing: custom.playing,
            speed: custom.speed,
            skipInactive: custom.skipInactive,
            effectiveDurationMs: custom.effectiveDurationMs,
          },
          emptyZeroDeltaPlaying: emptyAfterZero.playing,
          emptyIdx: findActiveTimelineItemIndex(emptyTl, 1000),
          nanIdx: findActiveTimelineItemIndex(tl, Number.NaN),
          infIdx: findActiveTimelineItemIndex(tl, Number.POSITIVE_INFINITY),
        }
      }),
    )
  },
  check: (_ops, trace, expected) =>
    differs('result', 'playback-controller-state-machine', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'fails-to-auto-pause-at-end',
      law: 'playback-controller-state-machine',
      history: { constructed: 'playback-ops:19' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    trace: (
                      obs.value as { value: { trace: Record<string, unknown>[] } }
                    ).value.trace.map((s, i) => (i === 5 ? { ...s, playing: true } : s)),
                  },
                },
              }
            : obs,
        ),
    },
  ],
})
