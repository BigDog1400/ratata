import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { RtrpError, encodeChunk } from '@ratata/replay-protocol'
import type {
  Compression,
  ReconstructedState,
  RtrpChunk,
  RtrpRecord,
  WireframeNode,
} from '@ratata/replay-protocol'
import type { EventRecord } from '../src/api/types.js'
import {
  buildMobileCanvasDrawPlan,
  hitTestMobileCanvas,
  loadReplaySession,
  reconstructMobileFrameAt,
  renderDrawPlanTo2dContext,
  seekToProductEvent,
  createPlaybackState,
} from '../src/replay/index.js'
import type { Canvas2DLike, MobileCanvasDrawPlan } from '../src/replay/index.js'

const SESSION_UUID = '01941234-5678-7abc-8def-111111111111'
const WINDOW_UUID = '01941234-5678-7abc-8def-222222222222'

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

function makeWireframeNodes(count: number, keyframeIndex: number): WireframeNode[] {
  const nodes: WireframeNode[] = []
  for (let i = 0; i < count; i++) {
    const masked = i === 0
    nodes.push({
      node_id: i + 1,
      parent_id: 0,
      kind: masked ? 'input' : i % 3 === 0 ? 'button' : 'text',
      visible: true,
      masked,
      clipped: false,
      clickable: i % 3 === 0,
      focused: i === 0,
      checked: false,
      disabled: false,
      x: 16,
      y: 24 + i * 28,
      w: 358,
      h: 24,
      bg_rgba: 0x1e293bff,
      fg_rgba: 0xf8fafcff,
      ...(masked
        ? { mask_reason: 'password_input' as const }
        : { text: { text_sid: 1, font_sp: 14, style: 0 } }),
      test_id_sid: 2,
    })
  }
  // Ensure variation across keyframes
  if (nodes.length > 1) {
    const second = nodes[1]!
    nodes[1] = {
      ...second,
      x: 16 + (keyframeIndex % 10),
    }
  }
  return nodes
}

function buildCompressedMobileChunk(
  compression: Compression,
  seq: number,
  baseTsMs: number,
  endTsMs: number,
  records: readonly RtrpRecord[],
): Uint8Array {
  const chunk: RtrpChunk = {
    header: {
      compression,
      capture_mode: 'mobile_wireframe',
      has_crc32: true,
      is_final: true,
      has_full_snapshot: true,
      session_id: SESSION_UUID,
      window_id: WINDOW_UUID,
      chunk_seq: seq,
      base_ts_ms: baseTsMs,
      end_ts_ms: endTsMs,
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
  return encodeChunk(chunk)
}

function makeNoopCanvas(): Canvas2DLike {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    save() {},
    restore() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    closePath() {},
    fill() {},
    stroke() {},
    fillText() {},
    setLineDash() {},
    drawImage() {},
  }
}

interface TimingSample {
  readonly cpuMs: number
  readonly wallMs: number
}

function measureCpuAndWallMs<T>(fn: () => T): {
  readonly result: T
  readonly sample: TimingSample
} {
  const wall0 = performance.now()
  const cpu0 = process.cpuUsage()
  const result = fn()
  const cpuDelta = process.cpuUsage(cpu0)
  const wallMs = performance.now() - wall0
  const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000
  return { result, sample: { cpuMs, wallMs } }
}

function buildLinearChainFrame(nodeCount: number): ReconstructedState {
  const nodes: WireframeNode[] = Array.from({ length: nodeCount }, (_, idx) => ({
    node_id: idx + 1,
    parent_id: idx, // linear chain 1->0, 2->1, ..., N->(N-1)
    kind: idx === nodeCount - 1 ? 'text' : 'container',
    visible: true,
    masked: idx === 0,
    ...(idx === 0 ? { mask_reason: 'explicit_mask' as const } : {}),
    clipped: false,
    clickable: false,
    focused: false,
    checked: false,
    disabled: false,
    x: 0,
    y: 0,
    w: 100,
    h: 20,
    ...(idx === nodeCount - 1 ? { text: { text_sid: 1, font_sp: 14, style: 0 } } : {}),
  }))

  const chunk = buildCompressedMobileChunk('zstd', 0, 1_000, 2_000, [
    { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['DEEP_CHAIN_SECRET'] } },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'keyframe',
        windows: [
          { win_id: 1, win_flags: 0, x: 0, y: 0, w: 390, h: 844, dim_alpha: 0, nodes },
        ],
      },
    },
  ])
  return reconstructMobileFrameAt(loadReplaySession(chunk, []), 1_500)!
}

function buildCycleFrame(
  nodeCount: number,
  pwNodeId: number,
  piiNodeId: number,
): ReconstructedState {
  const nodes: WireframeNode[] = Array.from({ length: nodeCount }, (_, idx) => {
    const id = idx + 1
    const nextId = id === nodeCount ? 1 : id + 1
    const isPw = id === pwNodeId
    const isPii = id === piiNodeId
    return {
      node_id: id,
      parent_id: nextId,
      kind: 'container' as const,
      visible: true,
      masked: isPw || isPii,
      ...(isPw
        ? { mask_reason: 'password_input' as const }
        : isPii
          ? { mask_reason: 'pii_scrubber' as const }
          : {}),
      clipped: false,
      clickable: false,
      focused: false,
      checked: false,
      disabled: false,
      x: 0,
      y: 0,
      w: 100,
      h: 20,
      ...(isPw || isPii ? {} : { text: { text_sid: 1, font_sp: 12, style: 0 } }),
    }
  })

  const chunk = buildCompressedMobileChunk('zstd', 0, 1_000, 2_000, [
    { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['CYCLE_SECRET'] } },
    {
      delta_ts_ms: 0,
      payload: {
        type: 'keyframe',
        windows: [
          { win_id: 1, win_flags: 0, x: 0, y: 0, w: 390, h: 844, dim_alpha: 0, nodes },
        ],
      },
    },
  ])
  return reconstructMobileFrameAt(loadReplaySession(chunk, []), 1_500)!
}

describe('RTRP v1 multi-compression stream round-trip & O(log K) seek performance', () => {
  const compressions: readonly Compression[] = ['zstd', 'deflate_raw', 'gzip', 'none']

  for (const compression of compressions) {
    it(`decodes real RTRP v1 mobile + product-event stream compressed with ${compression}`, () => {
      const records: RtrpRecord[] = [
        {
          delta_ts_ms: 0,
          payload: {
            type: 'string_table_append',
            strings: ['Checkout', 'checkout_btn'],
          },
        },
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
                nodes: makeWireframeNodes(6, 0),
              },
            ],
          },
        },
        {
          delta_ts_ms: 400,
          payload: {
            type: 'touch_event',
            phase: 'tap',
            pointer_id: 1,
            x_dp: 100,
            y_dp: 120,
            target_node_id: 2,
          },
        },
      ]

      const wireBytes = buildCompressedMobileChunk(compression, 0, 10_000, 12_000, records)
      const events: readonly EventRecord[] = [
        {
          uuid: '01941234-5678-7abc-8def-333333333333',
          project_id: 1,
          event: 'checkout_clicked',
          distinct_id: 'user_1',
          timestamp: '2026-12-26T00:00:10.500Z',
          ts_ms: 10_500,
          seq: 1,
          session_id: SESSION_UUID,
          properties: { plan: 'pro' },
          groups: {},
        },
      ]

      const session = loadReplaySession(wireBytes, events)
      expect(session.mode).toBe('mobile')
      expect(session.chunks).toHaveLength(1)
      expect(session.chunks[0]!.header.compression).toBe(compression)
      expect(session.canMountRrwebReplayer).toBe(false)
      expect(session.mobileIndex).not.toBeNull()

      const playback0 = createPlaybackState(session.timeline)
      const seekRes = seekToProductEvent(
        playback0,
        session.timeline,
        '01941234-5678-7abc-8def-333333333333',
      )
      expect(seekRes).not.toBeNull()
      expect(seekRes!.state.sessionTsMs).toBe(10_500)

      const frame = reconstructMobileFrameAt(session, seekRes!.state.sessionTsMs)
      expect(frame).not.toBeNull()
      expect(frame!.windows).toHaveLength(1)
      expect(frame!.activeTouches).toHaveLength(1)

      const plan = buildMobileCanvasDrawPlan(frame!, 420, 880)
      expect(plan.masks).toHaveLength(1)
      expect(plan.masks[0]!.reason).toBe('password_input')
      expect(plan.touches).toHaveLength(1)

      const summary = renderDrawPlanTo2dContext(makeNoopCanvas(), plan)
      expect(summary.windowsDrawn).toBe(1)
      expect(summary.nodesDrawn).toBe(6)
      expect(summary.textsDrawn).toBe(5) // node 1 is masked!
      expect(summary.masksDrawn).toBe(1)

      const maskBox = plan.masks[0]!.boundsPx
      const hit = hitTestMobileCanvas(plan, maskBox.x + 5, maskBox.y + 5)
      expect(hit.mask?.reason).toBe('password_input')
      expect(hit.node?.masked).toBe(true)
      expect(hit.node?.text).toBeUndefined()
    })
  }

  it('decodes real RTRP v1 web rrweb NDJSON stream across gzip & zstd', () => {
    for (const compression of ['gzip', 'zstd'] as const) {
      const chunk: RtrpChunk = {
        header: {
          compression,
          capture_mode: 'web_rrweb_ndjson',
          has_crc32: true,
          is_final: true,
          has_full_snapshot: true,
          session_id: SESSION_UUID,
          window_id: WINDOW_UUID,
          chunk_seq: 0,
          base_ts_ms: 50_000,
          end_ts_ms: 55_000,
          platform: 'web',
          viewport_w: 1440,
          viewport_h: 900,
          density_x100: 200,
          orientation: 'landscape_left',
          sdk_ver: '0.1.0',
          extensions: new Uint8Array(0),
        },
        payload: {
          kind: 'web_rrweb_ndjson',
          data: [
            JSON.stringify({ type: 4, timestamp: 50_000, data: { width: 1440, height: 900 } }),
            JSON.stringify({ type: 2, timestamp: 50_100, data: { node: { type: 0, id: 1 } } }),
            JSON.stringify({ type: 3, timestamp: 55_000, data: { source: 2 } }),
          ],
        },
      }
      const bytes = encodeChunk(chunk)
      const session = loadReplaySession(bytes, [])
      expect(session.mode).toBe('web')
      expect(session.canMountRrwebReplayer).toBe(true)
      expect(session.mobileIndex).toBeNull()
      expect(reconstructMobileFrameAt(session, 52_000)).toBeNull()
    }
  })

  it('performs O(log K) random keyframe seeks in < 2 ms across 60 keyframes & 240 deltas', () => {
    const keyframeCount = 60
    const deltasPerKeyframe = 4
    const chunkParts: Uint8Array[] = []
    const baseStart = 1_700_000_000_000

    for (let k = 0; k < keyframeCount; k++) {
      const chunkStart = baseStart + k * 5_000
      const records: RtrpRecord[] = [
        {
          delta_ts_ms: 0,
          payload: {
            type: 'string_table_append',
            strings: [`Screen ${k}`, `node_${k}`],
          },
        },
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
                nodes: makeWireframeNodes(25, k),
              },
              {
                win_id: 2,
                win_flags: 1, // dialog
                x: 40,
                y: 220,
                w: 310,
                h: 200,
                dim_alpha: 0,
                nodes: makeWireframeNodes(5, k),
              },
            ],
          },
        },
      ]

      for (let d = 1; d <= deltasPerKeyframe; d++) {
        records.push({
          delta_ts_ms: d * 1_000,
          payload: {
            type: 'delta_frame',
            win_id: 1,
            removed_ids: [],
            added_nodes: [],
            updated_nodes: [
              {
                node_id: 2 + (d % 10),
                pos: [16 + d * 2, 52 + d * 4],
              },
            ],
          },
        })
      }

      chunkParts.push(
        buildCompressedMobileChunk(
          k % 2 === 0 ? 'zstd' : 'deflate_raw',
          k,
          chunkStart,
          chunkStart + 4_500,
          records,
        ),
      )
    }

    const stream = concatBytes(chunkParts)
    const session = loadReplaySession(stream, [])
    expect(session.mobileIndex).not.toBeNull()
    expect(session.mobileIndex!.keyframes).toHaveLength(keyframeCount)

    // Warm up JIT cleanly
    for (let w = 0; w < 10; w++) {
      reconstructMobileFrameAt(session, baseStart + w * 13_333)
    }

    // Measure 120 deterministic pseudo-random seeks spanning the entire 300s session
    const totalDuration = keyframeCount * 5_000
    const seekDurationsMs: number[] = []
    let prev = reconstructMobileFrameAt(session, baseStart) ?? undefined

    for (let i = 0; i < 120; i++) {
      const targetTs = baseStart + ((i * 79_193) % totalDuration)
      const t0 = performance.now()
      const frame = reconstructMobileFrameAt(session, targetTs, prev)
      const dt = performance.now() - t0
      expect(frame).not.toBeNull()
      seekDurationsMs.push(dt)
      prev = frame ?? undefined
    }

    seekDurationsMs.sort((a, b) => a - b)
    const avgMs = seekDurationsMs.reduce((acc, v) => acc + v, 0) / seekDurationsMs.length
    const p95Ms = seekDurationsMs[Math.floor(seekDurationsMs.length * 0.95)]!

    expect(avgMs).toBeLessThan(2)
    expect(p95Ms).toBeLessThan(2)
  })

  it('rejects same-chunk_seq mixed web+mobile streams in either arrival order', () => {
    const webChunk = encodeChunk({
      header: {
        compression: 'none',
        capture_mode: 'web_rrweb_ndjson',
        has_crc32: true,
        is_final: true,
        has_full_snapshot: true,
        session_id: SESSION_UUID,
        window_id: WINDOW_UUID,
        chunk_seq: 0,
        base_ts_ms: 1_000,
        end_ts_ms: 2_000,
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
        data: [JSON.stringify({ type: 2, timestamp: 1_000, data: {} })],
      },
    })
    const mobileChunk = buildCompressedMobileChunk('none', 0, 1_000, 2_000, [
      {
        delta_ts_ms: 0,
        payload: {
          type: 'keyframe',
          windows: [
            { win_id: 1, win_flags: 0, x: 0, y: 0, w: 390, h: 844, dim_alpha: 0, nodes: [] },
          ],
        },
      },
    ])

    for (const combined of [
      concatBytes([webChunk, mobileChunk]),
      concatBytes([mobileChunk, webChunk]),
    ]) {
      try {
        loadReplaySession(combined, [])
        expect.unreachable('expected RtrpError(payload_mode_mismatch)')
      } catch (err) {
        expect(err).toBeInstanceOf(RtrpError)
        expect((err as RtrpError).code).toBe('payload_mode_mismatch')
      }
    }
  })

  it('propagates masked-ancestor redaction and clips giant 10M MaskBox hatching to canvas bounds', () => {
    const chunkBytes = buildCompressedMobileChunk('none', 0, 1_000, 2_000, [
      {
        delta_ts_ms: 0,
        payload: {
          type: 'string_table_append',
          strings: ['CANARY_MASKED_SUBTREE_SECRET_42'],
        },
      },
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
              w: 400,
              h: 800,
              dim_alpha: 0,
              nodes: [
                {
                  node_id: 1,
                  parent_id: 0,
                  kind: 'container',
                  visible: true,
                  masked: true,
                  mask_reason: 'explicit_mask',
                  clipped: false,
                  clickable: false,
                  focused: false,
                  checked: false,
                  disabled: false,
                  x: 10,
                  y: 10,
                  w: 200,
                  h: 100,
                },
                {
                  node_id: 2,
                  parent_id: 1,
                  kind: 'text',
                  visible: true,
                  masked: false,
                  clipped: false,
                  clickable: false,
                  focused: false,
                  checked: false,
                  disabled: false,
                  x: 20,
                  y: 20,
                  w: 180,
                  h: 40,
                  text: { text_sid: 1, font_sp: 14, style: 0 },
                },
              ],
            },
          ],
        },
      },
      {
        delta_ts_ms: 10,
        payload: {
          type: 'mask_region',
          win_id: 1,
          boxes: [{ x: 0, y: 0, w: 10_000_000, h: 10_000_000, reason: 'explicit_mask' }],
        },
      },
    ])

    const session = loadReplaySession(chunkBytes, [])
    const frame = reconstructMobileFrameAt(session, 1_500)!
    const plan = buildMobileCanvasDrawPlan(frame, 424, 824)

    let moveCount = 0
    const drawnTexts: string[] = []
    const ctx: Canvas2DLike = {
      ...makeNoopCanvas(),
      moveTo() {
        moveCount += 1
      },
      fillText(text) {
        drawnTexts.push(text)
      },
    }

    // Warm up JIT cleanly before timing
    renderDrawPlanTo2dContext(makeNoopCanvas(), plan)

    const t0 = performance.now()
    renderDrawPlanTo2dContext(ctx, plan)
    const elapsedMs = performance.now() - t0

    expect(drawnTexts).toEqual([])
    expect(moveCount).toBeLessThanOrEqual(200)
    expect(elapsedMs).toBeLessThan(25)

    const hit = hitTestMobileCanvas(plan, 50, 50)
    expect(hit.node?.nodeId).toBe(2)
    expect(hit.node?.masked).toBe(true)
    expect(hit.node?.maskReason).toBe('explicit_mask')
    expect(hit.node?.text).toBeUndefined()
  })

  it('builds 4,096-node linear chain and 4,096-node cycle draw plans in O(N) (CPU budget, wall ceiling & N=4096 vs 16xN=256 scaling ratio) with exact nearest-reason parity', () => {
    const LARGE_N = 4096
    const SMALL_N = 256
    const SMALL_BATCH_CALLS = LARGE_N / SMALL_N // 16 calls x 256 nodes = 4,096 nodes per sample
    const SAMPLE_COUNT = 5
    const MEDIAN_INDEX = Math.floor(SAMPLE_COUNT / 2)

    const chainFrame = buildLinearChainFrame(LARGE_N)
    const smallChainFrame = buildLinearChainFrame(SMALL_N)

    // 4,096-node cycle (1->2->...->4096->1) with two distinct mask reasons:
    // node 1000 has 'password_input', node 3000 has 'pii_scrubber'
    // Walking forward along parent_id:
    //   1..1000    -> nearest masked ancestor is 1000 ('password_input')
    //   1001..3000 -> nearest masked ancestor is 3000 ('pii_scrubber')
    //   3001..4096 -> wraps around to 1000 ('password_input')
    const cycleFrame = buildCycleFrame(LARGE_N, 1000, 3000)
    const smallCycleFrame = buildCycleFrame(SMALL_N, 64, 192)

    // Warm up JIT cleanly before timing
    for (let w = 0; w < 5; w++) {
      buildMobileCanvasDrawPlan(chainFrame, 424, 824)
      buildMobileCanvasDrawPlan(cycleFrame, 424, 824)
      buildMobileCanvasDrawPlan(smallChainFrame, 424, 824)
      buildMobileCanvasDrawPlan(smallCycleFrame, 424, 824)
    }

    const chainCpuMs: number[] = []
    const chainWallMs: number[] = []
    const cycleCpuMs: number[] = []
    const cycleWallMs: number[] = []
    const smallChainBatchCpuMs: number[] = []
    const smallCycleBatchCpuMs: number[] = []

    let chainPlan: MobileCanvasDrawPlan = buildMobileCanvasDrawPlan(chainFrame, 424, 824)
    let cyclePlan: MobileCanvasDrawPlan = buildMobileCanvasDrawPlan(cycleFrame, 424, 824)
    let smallChainPlan: MobileCanvasDrawPlan = buildMobileCanvasDrawPlan(smallChainFrame, 424, 824)
    let smallCyclePlan: MobileCanvasDrawPlan = buildMobileCanvasDrawPlan(smallCycleFrame, 424, 824)

    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const chainRun = measureCpuAndWallMs(() => buildMobileCanvasDrawPlan(chainFrame, 424, 824))
      chainPlan = chainRun.result
      chainCpuMs.push(chainRun.sample.cpuMs)
      chainWallMs.push(chainRun.sample.wallMs)

      const cycleRun = measureCpuAndWallMs(() => buildMobileCanvasDrawPlan(cycleFrame, 424, 824))
      cyclePlan = cycleRun.result
      cycleCpuMs.push(cycleRun.sample.cpuMs)
      cycleWallMs.push(cycleRun.sample.wallMs)

      const smallChainRun = measureCpuAndWallMs(() => {
        let last = smallChainPlan
        for (let b = 0; b < SMALL_BATCH_CALLS; b++) {
          last = buildMobileCanvasDrawPlan(smallChainFrame, 424, 824)
        }
        return last
      })
      smallChainPlan = smallChainRun.result
      smallChainBatchCpuMs.push(smallChainRun.sample.cpuMs)

      const smallCycleRun = measureCpuAndWallMs(() => {
        let last = smallCyclePlan
        for (let b = 0; b < SMALL_BATCH_CALLS; b++) {
          last = buildMobileCanvasDrawPlan(smallCycleFrame, 424, 824)
        }
        return last
      })
      smallCyclePlan = smallCycleRun.result
      smallCycleBatchCpuMs.push(smallCycleRun.sample.cpuMs)
    }

    chainCpuMs.sort((a, b) => a - b)
    chainWallMs.sort((a, b) => a - b)
    cycleCpuMs.sort((a, b) => a - b)
    cycleWallMs.sort((a, b) => a - b)
    smallChainBatchCpuMs.sort((a, b) => a - b)
    smallCycleBatchCpuMs.sort((a, b) => a - b)

    // Contention-immune process CPU-time budgets (Vitest runs files in isolated child forks)
    expect(chainCpuMs[0]!).toBeLessThan(35)
    expect(cycleCpuMs[0]!).toBeLessThan(35)
    expect(chainCpuMs[MEDIAN_INDEX]!).toBeLessThan(60)
    expect(cycleCpuMs[MEDIAN_INDEX]!).toBeLessThan(60)

    // Contention-safe wall-clock regression ceilings (>10x below the 2,522-3,676 ms O(N^2) regression)
    expect(chainWallMs[0]!).toBeLessThan(150)
    expect(cycleWallMs[0]!).toBeLessThan(150)
    expect(chainWallMs[MEDIAN_INDEX]!).toBeLessThan(250)
    expect(cycleWallMs[MEDIAN_INDEX]!).toBeLessThan(250)

    // O(N) scaling-ratio check: 1 x N=4096 vs 16 x N=256 (equal 4,096 total nodes per sample).
    // Under O(N), ratio is ~1x; under O(N^2), (4096^2) / (16 * 256^2) = 16x.
    const chainScalingRatio = chainCpuMs[0]! / Math.max(smallChainBatchCpuMs[0]!, 1.0)
    const cycleScalingRatio = cycleCpuMs[0]! / Math.max(smallCycleBatchCpuMs[0]!, 1.0)
    expect(chainScalingRatio).toBeLessThan(8)
    expect(cycleScalingRatio).toBeLessThan(8)

    // Verify N=256 baseline plans produce expected node & mask counts with zero text leaked
    const smallChainOut = smallChainPlan.windows[0]!.nodes
    expect(smallChainOut).toHaveLength(SMALL_N)
    expect(smallChainPlan.masks).toHaveLength(SMALL_N)
    expect(
      smallChainOut.every(
        (n) => n.masked && n.maskReason === 'explicit_mask' && n.text === undefined,
      ),
    ).toBe(true)

    const smallCycleOut = smallCyclePlan.windows[0]!.nodes
    expect(smallCycleOut).toHaveLength(SMALL_N)
    expect(smallCyclePlan.masks).toHaveLength(SMALL_N)
    for (const n of smallCycleOut) {
      const expectedReason = n.nodeId >= 65 && n.nodeId <= 192 ? 'pii_scrubber' : 'password_input'
      expect(n.masked).toBe(true)
      expect(n.maskReason).toBe(expectedReason)
      expect(n.text).toBeUndefined()
    }

    // All 4,096 chain nodes must inherit explicit_mask with zero text leaked
    const chainOut = chainPlan.windows[0]!.nodes
    expect(chainOut).toHaveLength(4096)
    expect(chainOut.every((n) => n.masked && n.maskReason === 'explicit_mask' && n.text === undefined)).toBe(
      true,
    )

    // All 4,096 cycle nodes must match exact brute-force nearest forward ancestor reason
    const cycleOut = cyclePlan.windows[0]!.nodes
    expect(cycleOut).toHaveLength(4096)
    for (const n of cycleOut) {
      const expectedReason = n.nodeId >= 1001 && n.nodeId <= 3000 ? 'pii_scrubber' : 'password_input'
      expect(n.masked).toBe(true)
      expect(n.maskReason).toBe(expectedReason)
      expect(n.text).toBeUndefined()
    }

    // Lollipop parity check: stem 500 -> 501 (own reason) -> 502 (unmasked) -> cycle 503 -> 504 (masked: sensitive_input) -> 503
    const lollipopNodes: WireframeNode[] = [
      {
        node_id: 500, parent_id: 501, kind: 'text', visible: true, masked: false,
        clipped: false, clickable: false, focused: false, checked: false, disabled: false,
        x: 0, y: 0, w: 80, h: 20, text: { text_sid: 1, font_sp: 12, style: 0 },
      },
      {
        node_id: 501, parent_id: 502, kind: 'container', visible: true, masked: true, mask_reason: 'explicit_mask',
        clipped: false, clickable: false, focused: false, checked: false, disabled: false,
        x: 0, y: 20, w: 80, h: 20,
      },
      {
        node_id: 502, parent_id: 503, kind: 'text', visible: true, masked: false,
        clipped: false, clickable: false, focused: false, checked: false, disabled: false,
        x: 0, y: 40, w: 80, h: 20, text: { text_sid: 1, font_sp: 12, style: 0 },
      },
      {
        node_id: 503, parent_id: 504, kind: 'text', visible: true, masked: false,
        clipped: false, clickable: false, focused: false, checked: false, disabled: false,
        x: 0, y: 60, w: 80, h: 20, text: { text_sid: 1, font_sp: 12, style: 0 },
      },
      {
        node_id: 504, parent_id: 503, kind: 'container', visible: true, masked: true, mask_reason: 'sensitive_input',
        clipped: false, clickable: false, focused: false, checked: false, disabled: false,
        x: 0, y: 80, w: 80, h: 20,
      },
    ]
    const lollipopChunk = buildCompressedMobileChunk('zstd', 0, 1_000, 2_000, [
      { delta_ts_ms: 0, payload: { type: 'string_table_append', strings: ['LOLLIPOP_SECRET'] } },
      {
        delta_ts_ms: 0,
        payload: {
          type: 'keyframe',
          windows: [
            { win_id: 1, win_flags: 0, x: 0, y: 0, w: 390, h: 844, dim_alpha: 0, nodes: lollipopNodes },
          ],
        },
      },
    ])
    const lollipopPlan = buildMobileCanvasDrawPlan(
      reconstructMobileFrameAt(loadReplaySession(lollipopChunk, []), 1_500)!,
      424,
      824,
    )
    const byId = new Map(lollipopPlan.windows[0]!.nodes.map((n) => [n.nodeId, n]))
    expect(byId.get(500)?.maskReason).toBe('explicit_mask')
    expect(byId.get(501)?.maskReason).toBe('explicit_mask')
    expect(byId.get(502)?.maskReason).toBe('sensitive_input')
    expect(byId.get(503)?.maskReason).toBe('sensitive_input')
    expect(byId.get(504)?.maskReason).toBe('sensitive_input')
    expect(lollipopPlan.windows[0]!.nodes.every((n) => n.masked && n.text === undefined)).toBe(true)
  })
})
