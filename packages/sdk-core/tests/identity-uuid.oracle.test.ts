import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  formatIsoTimestamp,
  MAX_ISO_TIMESTAMP_MS,
  MIN_ISO_TIMESTAMP_MS,
  resolveClock,
  resolveRng,
  utf8ByteLength,
} from '../src/clock.js'
import {
  applyPersonPropertyUpdates,
  assignOwn,
  cleanProperties,
  cloneJsonValue,
  isDistinctIdIllegal,
  isDistinctIdUnmergeable,
  isPlainObject,
  jsonValueEquals,
  MAX_DISTINCT_ID_CHARS,
  MAX_EVENT_NAME_CHARS,
  MAX_GROUP_TYPES,
  unicodeScalarCount,
} from '../src/identity.js'
import type { CleanPropertyMap, GlobalRuntimeEnv, JsonValue, PropertyMap } from '../src/types.js'
import {
  extractUuidV7TimestampMs,
  formatUuidBytes,
  MAX_UUIDV7_TS_MS,
  UuidV7Generator,
} from '../src/uuid.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

function captureErr(fn: () => unknown): { ok: true; value: unknown } | { ok: false; name: string } {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    return { ok: false, name: err instanceof Error ? err.name : typeof err }
  }
}

// ---------------------------------------------------------------------------
// Independent pure reference models (ZERO runtime imports from src/)
// ---------------------------------------------------------------------------

const REF_CI = [
  'anonymous',
  'guest',
  'distinctid',
  'distinct_id',
  'id',
  'not_authenticated',
  'email',
  'undefined',
  'true',
  'false',
]
const REF_CS = [
  '[object Object]',
  'NaN',
  'None',
  'none',
  'null',
  '0',
  '$posthog_cookieless',
  '$ratata_cookieless',
]

function refScalarCount(s: string): number {
  return Array.from(s).length
}

const REF_WS_RE =
  /^[\t-\r \x85\xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+|[\t-\r \x85\xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/g

function refTrimWs(s: string): string {
  return s.replace(REF_WS_RE, '')
}

function refIsIllegal(id: string): boolean {
  const t = refTrimWs(id)
  if (t.length === 0) return true
  let inner = t
  if (t.length >= 2) {
    const first = t.charAt(0)
    const last = t.charAt(t.length - 1)
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      inner = t.slice(1, t.length - 1)
    }
  }
  const s = refTrimWs(inner)
  if (s.length === 0) return true
  if (REF_CI.includes(s.toLowerCase())) return true
  return REF_CS.includes(s)
}

function refIsUnmergeable(id: string): boolean {
  return refIsIllegal(id) || id.indexOf('\0') !== -1 || refScalarCount(id) > 400
}

function refDeepEq(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const aArr = Array.isArray(a)
  const bArr = Array.isArray(b)
  if (aArr !== bArr) return false
  if (aArr) {
    const xa = a as ReadonlyArray<JsonValue>
    const xb = b as ReadonlyArray<JsonValue>
    if (xa.length !== xb.length) return false
    for (let i = 0; i < xa.length; i++) {
      if (!refDeepEq(xa[i]!, xb[i]!)) return false
    }
    return true
  }
  const oa = a as Record<string, JsonValue>
  const ob = b as Record<string, JsonValue>
  const ka = Object.keys(oa)
  const kb = Object.keys(ob)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(ob, k)) return false
    if (!refDeepEq(oa[k]!, ob[k]!)) return false
  }
  return true
}

function refUtf8Bytes(str: string): number {
  let total = 0
  let i = 0
  while (i < str.length) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      total += 1
      i += 1
    } else if (c < 0x800) {
      total += 2
      i += 1
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        total += 4
        i += 2
      } else {
        total += 3
        i += 1
      }
    } else {
      total += 3
      i += 1
    }
  }
  return total
}

function makeDeterministicRng(seed: number, fixedBytes?: ReadonlyArray<number>): {
  nextFloat: () => number
  fillBytes: (target: Uint8Array) => void
} {
  let state = (seed >>> 0) || 1
  let idx = 0
  const nextByte = (): number => {
    if (fixedBytes !== undefined && fixedBytes.length > 0) {
      const v = fixedBytes[idx % fixedBytes.length]! & 0xff
      idx += 1
      return v
    }
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return (state >>> 24) & 0xff
  }
  return {
    nextFloat: () => nextByte() / 256,
    fillBytes: (target: Uint8Array) => {
      for (let i = 0; i < target.length; i++) target[i] = nextByte()
    },
  }
}

// ---------------------------------------------------------------------------
// 1. Identity blocklist, scalar count & property updates (owns src/identity.ts)
// ---------------------------------------------------------------------------

type LeafVal = string | number | boolean | null
type FlatJsonVal = LeafVal | ReadonlyArray<LeafVal> | Readonly<Record<string, LeafVal>>

interface IdentityHistory {
  readonly id: string
  readonly initialProps: ReadonlyArray<readonly [string, FlatJsonVal]>
  readonly setProps: ReadonlyArray<readonly [string, FlatJsonVal | null, boolean]>
  readonly setOnceProps: ReadonlyArray<readonly [string, FlatJsonVal | null, boolean]>
  readonly eqLeft: FlatJsonVal
  readonly eqRight: FlatJsonVal
  readonly plainProbeKind: 'obj' | 'null' | 'arr' | 'prim'
}

const jsonLeafArb: fc.Arbitrary<LeafVal> = fc.oneof(
  fc.string({ maxLength: 8 }),
  fc.integer({ min: -100, max: 100 }),
  fc.boolean(),
  fc.constant(null),
)

const jsonValArb: fc.Arbitrary<FlatJsonVal> = fc.oneof(
  jsonLeafArb,
  fc.array(jsonLeafArb, { maxLength: 3 }),
  fc.dictionary(fc.constantFrom('a', 'b', 'c'), jsonLeafArb, { maxKeys: 3 }),
)

const identityHistoryArb: fc.Arbitrary<IdentityHistory> = fc.record({
  id: fc.oneof(
    fc.constantFrom(
      'anonymous',
      'ANONYMOUS',
      '  "guest"  ',
      "' null '",
      '0',
      'NaN',
      '[object Object]',
      '$posthog_cookieless',
      '$ratata_cookieless',
      'NULL',
      'user_123',
      "'",
      '"',
      '""',
      "''",
      '   ',
      'bad\0id',
      '\u0085null',
      "'\u0085null\u0085'",
      '\uFEFFnull',
      "'\uFEFFnull'",
      '😀'.repeat(400),
      '😀'.repeat(401),
    ),
    fc.string({ maxLength: 24, unit: 'binary' }),
  ),
  initialProps: fc.array(fc.tuple(fc.constantFrom('k1', 'k2', 'k3', 'k4', 'k5'), jsonValArb), { maxLength: 3 }),
  setProps: fc.array(
    fc.tuple(fc.constantFrom('k1', 'k2', 'k3', 'k4', 'k5'), fc.oneof(jsonValArb, fc.constant(null)), fc.boolean()),
    { maxLength: 3 },
  ),
  setOnceProps: fc.array(
    fc.tuple(fc.constantFrom('k1', 'k2', 'k3', 'k4', 'k5'), fc.oneof(jsonValArb, fc.constant(null)), fc.boolean()),
    { maxLength: 3 },
  ),
  eqLeft: jsonValArb,
  eqRight: jsonValArb,
  plainProbeKind: fc.constantFrom('obj', 'null', 'arr', 'prim'),
})

oracleProperty({
  id: 'illegal-distinct-id-and-properties',
  owns: ['src/identity.ts'],
  law: {
    statement:
      'Distinct ID validation matches Ratata/PostHog blocklist, quote stripping, NUL rejection, and 400 Unicode-scalar cap; property updates apply $set_once before $set with deep JSON equality and immutable cloning.',
    authority: 'docs/protocol.md §2.5 & crates/ratata-core/src/identity.rs',
    limits: 'Tests ASCII, quoted, NUL, and multi-byte emoji scalar boundaries up to 401 scalars.',
  },
  histories: {
    arbitrary: identityHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'illegal-ci',
      'illegal-cs',
      'single-quote-valid',
      'nul-byte',
      'scalar-400-valid',
      'scalar-401-invalid',
      'props-changed',
      'props-unchanged',
    ],
    constructed: [
      {
        name: 'all-case-insensitive-quoted',
        enters: ['illegal-ci', 'props-changed'],
        build: () => ({
          id: '  "Anonymous"  ',
          initialProps: [['k1', { a: 1 }]],
          setProps: [
            ['k1', { a: 2 }, false],
            ['k2', 'v2', false],
          ],
          setOnceProps: [
            ['k1', 'ignored', false],
            ['k3', [1, 2], false],
          ],
          eqLeft: [1, true],
          eqRight: [1, false],
          plainProbeKind: 'obj',
        }),
      },
      {
        name: 'case-sensitive-single-quoted',
        enters: ['illegal-cs', 'props-unchanged'],
        build: () => ({
          id: " 'null' ",
          initialProps: [['k1', [1, 2]]],
          setProps: [['k1', [1, 2], false]],
          setOnceProps: [['k1', 'blocked', false]],
          eqLeft: { a: 1, b: 2 },
          eqRight: { b: 2, a: 1 },
          plainProbeKind: 'arr',
        }),
      },
      {
        name: 'single-quote-char-is-valid',
        enters: ['single-quote-valid'],
        build: () => ({
          id: "'",
          initialProps: [],
          setProps: [['k1', null, true]],
          setOnceProps: [['k2', null, true]],
          eqLeft: { a: 1 },
          eqRight: { a: 1, b: 2 },
          plainProbeKind: 'null',
        }),
      },
      {
        name: 'nul-byte-unmergeable',
        enters: ['nul-byte'],
        build: () => ({
          id: 'user\0abc',
          initialProps: [],
          setProps: [],
          setOnceProps: [],
          eqLeft: [1],
          eqRight: { a: 1 },
          plainProbeKind: 'prim',
        }),
      },
      {
        name: 'emoji-400-scalars-valid',
        enters: ['scalar-400-valid'],
        build: () => ({
          id: '😀'.repeat(400),
          initialProps: [],
          setProps: [['k1', 'x', false]],
          setOnceProps: [['k1', 'y', false]],
          eqLeft: [1, 2],
          eqRight: [1],
          plainProbeKind: 'obj',
        }),
      },
      {
        name: 'emoji-401-scalars-unmergeable',
        enters: ['scalar-401-invalid'],
        build: () => ({
          id: '😀'.repeat(401),
          initialProps: [],
          setProps: [],
          setOnceProps: [],
          eqLeft: { a: 1 },
          eqRight: { c: 1 },
          plainProbeKind: 'obj',
        }),
      },
    ],
  },
  model: (h) => {
    const existing: CleanPropertyMap = {}
    for (const [k, v] of h.initialProps) existing[k] = JSON.parse(JSON.stringify(v)) as JsonValue
    const setMap: PropertyMap = {}
    for (const [k, v, omit] of h.setProps) setMap[k] = omit ? undefined : v
    const setOnceMap: PropertyMap = {}
    for (const [k, v, omit] of h.setOnceProps) setOnceMap[k] = omit ? undefined : v

    let changed = false
    for (const k of Object.keys(setOnceMap)) {
      const v = setOnceMap[k]
      if (v !== undefined && !Object.prototype.hasOwnProperty.call(existing, k)) {
        existing[k] = JSON.parse(JSON.stringify(v)) as JsonValue
        changed = true
      }
    }
    for (const k of Object.keys(setMap)) {
      const v = setMap[k]
      if (
        v !== undefined &&
        (!Object.prototype.hasOwnProperty.call(existing, k) || !refDeepEq(existing[k]!, v))
      ) {
        existing[k] = JSON.parse(JSON.stringify(v)) as JsonValue
        changed = true
      }
    }

    const cleanedSet: CleanPropertyMap = {}
    for (const k of Object.keys(setMap)) {
      if (setMap[k] !== undefined) cleanedSet[k] = JSON.parse(JSON.stringify(setMap[k]!)) as JsonValue
    }

    return {
      constants: { maxDistinct: 400, maxEvent: 256, maxGroup: 5 },
      illegal: refIsIllegal(h.id),
      unmergeable: refIsUnmergeable(h.id),
      scalars: refScalarCount(h.id),
      changed,
      existing,
      cleanedSet,
      cleanedUndef: {},
      eqResult: refDeepEq(h.eqLeft, h.eqRight),
      plainResult: h.plainProbeKind === 'obj',
      allCiBlocked: true,
      allCsBlocked: true,
      validCaseVariantsAllowed: true,
      cloneIsolated: true,
      protoSafeOk: true,
      undefNoChange: false,
    }
  },
  driver: (h, observe) => {
    try {
      const illegal = isDistinctIdIllegal(h.id)
      const unmergeable = isDistinctIdUnmergeable(h.id)
      const scalars = unicodeScalarCount(h.id)

      const trimmed = refTrimWs(h.id)
      const stripped =
        trimmed.length >= 2 &&
        ((trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") ||
          (trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"'))
          ? refTrimWs(trimmed.slice(1, -1))
          : trimmed
      if (REF_CI.includes(stripped.toLowerCase())) observe('reach', 'illegal-ci')
      if (REF_CS.includes(stripped)) observe('reach', 'illegal-cs')
      if (h.id === "'" || h.id === '"') observe('reach', 'single-quote-valid')
      if (h.id.includes('\0')) observe('reach', 'nul-byte')
      if (scalars === 400 && !unmergeable) observe('reach', 'scalar-400-valid')
      if (scalars === 401 && unmergeable) observe('reach', 'scalar-401-invalid')

      const existing: CleanPropertyMap = {}
      for (const [k, v] of h.initialProps) existing[k] = cloneJsonValue(v)
      const setMap: PropertyMap = {}
      for (const [k, v, omit] of h.setProps) setMap[k] = omit ? undefined : v
      const setOnceMap: PropertyMap = {}
      for (const [k, v, omit] of h.setOnceProps) setOnceMap[k] = omit ? undefined : v

      const changed = applyPersonPropertyUpdates(existing, setMap, setOnceMap)
      observe('reach', changed ? 'props-changed' : 'props-unchanged')

      const cleanedSet = cleanProperties(setMap)
      const cleanedUndef = cleanProperties(undefined)
      const eqResult = jsonValueEquals(h.eqLeft, h.eqRight)
      const plainProbe: unknown =
        h.plainProbeKind === 'obj'
          ? { x: 1 }
          : h.plainProbeKind === 'null'
            ? null
            : h.plainProbeKind === 'arr'
              ? [1]
              : 42
      const plainResult = isPlainObject(plainProbe)

      const allCiBlocked = REF_CI.every(
        (tok) =>
          isDistinctIdIllegal(tok) &&
          isDistinctIdIllegal(tok.toUpperCase()) &&
          isDistinctIdIllegal(`'${tok}'`) &&
          isDistinctIdIllegal(`"${tok}"`),
      )
      const allCsBlocked =
        REF_CS.every((tok) => isDistinctIdIllegal(tok) && isDistinctIdIllegal(`"${tok}"`)) &&
        isDistinctIdIllegal('""') &&
        isDistinctIdIllegal("''") &&
        isDistinctIdIllegal('   ') &&
        isDistinctIdIllegal('\u0085null') &&
        isDistinctIdIllegal("'\u0085null\u0085'") &&
        !isDistinctIdIllegal('"') &&
        !isDistinctIdIllegal("'a") &&
        !isDistinctIdIllegal("a'") &&
        !isDistinctIdIllegal('"a') &&
        !isDistinctIdIllegal('a"')
      const validCaseVariantsAllowed =
        !isDistinctIdIllegal('NULL') &&
        !isDistinctIdIllegal('NAN') &&
        !isDistinctIdIllegal('NONE') &&
        !isDistinctIdIllegal('[object object]') &&
        !isDistinctIdIllegal('\uFEFFnull') &&
        !isDistinctIdIllegal("'\uFEFFnull'") &&
        !isDistinctIdUnmergeable('user_42') &&
        !jsonValueEquals([1], { '0': 1 }) &&
        !jsonValueEquals(null, { a: 1 }) &&
        !jsonValueEquals({ a: 1 }, null)

      const nested: Record<string, JsonValue> = { a: [1, { b: 'orig' }] }
      const cloned = cloneJsonValue(nested) as Record<string, JsonValue>
      ;(cloned['a'] as JsonValue[])[0] = 99
      const descA = Object.getOwnPropertyDescriptor(cloned, 'a')
      cloned['a'] = 42
      const writableOk = cloned['a'] === 42
      delete cloned['a']
      const configurableOk = !Object.hasOwn(cloned, 'a')
      const cloneIsolated =
        refDeepEq(nested, { a: [1, { b: 'orig' }] }) &&
        descA?.enumerable === true &&
        descA.writable === true &&
        descA.configurable === true &&
        writableOk &&
        configurableOk

      const protoIn = JSON.parse('{"__proto__":{"isAdmin":true},"x":1}') as PropertyMap
      const clonedProto = cloneJsonValue(protoIn as JsonValue) as Record<string, JsonValue>
      const cleanedProto = cleanProperties(protoIn)
      const assignedProto: CleanPropertyMap = {}
      assignOwn(assignedProto, cleanedProto)
      const personTarget: CleanPropertyMap = {}
      const setOnceProto = applyPersonPropertyUpdates(personTarget, undefined, protoIn)
      const setProto = applyPersonPropertyUpdates(
        personTarget,
        JSON.parse('{"__proto__":{"isAdmin":false}}') as PropertyMap,
        undefined,
      )
      const protoSafeOk =
        Object.getPrototypeOf(clonedProto) === Object.prototype &&
        Object.hasOwn(clonedProto, '__proto__') &&
        !('isAdmin' in clonedProto) &&
        Object.getPrototypeOf(cleanedProto) === Object.prototype &&
        Object.hasOwn(cleanedProto, '__proto__') &&
        Object.getPrototypeOf(assignedProto) === Object.prototype &&
        Object.hasOwn(assignedProto, '__proto__') &&
        assignedProto['x'] === 1 &&
        Object.getPrototypeOf(personTarget) === Object.prototype &&
        Object.hasOwn(personTarget, '__proto__') &&
        setOnceProto &&
        setProto &&
        (personTarget['__proto__'] as Record<string, JsonValue>)['isAdmin'] === false

      const undefNoChange = applyPersonPropertyUpdates({}, undefined, undefined)

      observe('result', {
        constants: {
          maxDistinct: MAX_DISTINCT_ID_CHARS,
          maxEvent: MAX_EVENT_NAME_CHARS,
          maxGroup: MAX_GROUP_TYPES,
        },
        illegal,
        unmergeable,
        scalars,
        changed,
        existing,
        cleanedSet,
        cleanedUndef,
        eqResult,
        plainResult,
        allCiBlocked,
        allCsBlocked,
        validCaseVariantsAllowed,
        cloneIsolated,
        protoSafeOk,
        undefNoChange,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'identity parity', crash, undefined) ?? pass
    return differs('result', 'identity parity', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong illegal decision',
      law: 'identity parity',
      history: { constructed: 'all-case-insensitive-quoted' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), illegal: false } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 2. RFC 9562 UUIDv7 generator & timestamp extraction (owns src/uuid.ts)
// ---------------------------------------------------------------------------

interface UuidStep {
  readonly mode: 'explicit' | 'clock'
  readonly tsMs: number
}

interface UuidHistory {
  readonly seed: number
  readonly steps: ReadonlyArray<UuidStep>
  readonly forceOverflow: boolean
  readonly probeUuid: string
}

const uuidHistoryArb: fc.Arbitrary<UuidHistory> = fc.record({
  seed: fc.integer({ min: 1, max: 10_000 }),
  steps: fc.array(
    fc.record({
      mode: fc.constantFrom('explicit', 'clock'),
      tsMs: fc.integer({ min: -100, max: 0xffff_ffff_ffff + 200 }),
    }),
    { minLength: 1, maxLength: 6 },
  ),
  forceOverflow: fc.oneof(
    { weight: 9, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  probeUuid: fc.oneof(
    fc.string({ maxLength: 50 }),
    fc.constant('01941234-5678-7abc-8def-0123456789ab'),
    fc.constant('01941234-5678-4abc-8def-0123456789ab'),
    fc.constant('01941234-5678-7abc-0def-0123456789ab'),
  ),
})

oracleProperty({
  id: 'uuidv7-rfc9562-monotonicity',
  owns: ['src/uuid.ts'],
  law: {
    statement:
      'UuidV7Generator produces RFC 9562 v7 variant-2 UUIDs matching exact 48-bit clamped timestamps with strict monotonicity across same-ms, backward-clock, 12-bit carry overflow, and 62-bit tail saturation at MAX_UUIDV7_TS_MS.',
    authority: 'RFC 9562 §5.7 & docs/protocol.md §2.2',
    limits: 'Tests up to 2,100 same-ms IDs for 12-bit carry overflow and 48-bit saturation.',
  },
  histories: {
    arbitrary: uuidHistoryArb,
    runs: 5,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: ['negative-clamp', 'max-clamp', 'same-ms-monotonic', 'randA-carry', 'max-carry-sat', 'invalid-bytes'],
    constructed: [
      {
        name: 'negative-and-same-ms',
        enters: ['negative-clamp', 'same-ms-monotonic', 'invalid-bytes'],
        build: () => ({
          seed: 7,
          steps: [
            { mode: 'explicit', tsMs: -10 },
            { mode: 'explicit', tsMs: 0 },
            { mode: 'clock', tsMs: 1_700_000_000_000 },
            { mode: 'clock', tsMs: 1_700_000_000_000 },
            { mode: 'explicit', tsMs: 1_699_999_999_000 },
          ],
          forceOverflow: false,
          probeUuid: '01941234-5678-7ABC-BDEF-0123456789AB',
        }),
      },
      {
        name: 'max-timestamp-clamp',
        enters: ['max-clamp'],
        build: () => ({
          seed: 9,
          steps: [
            { mode: 'explicit', tsMs: 0xffff_ffff_ffff + 100 },
            { mode: 'explicit', tsMs: 0xffff_ffff_ffff },
          ],
          forceOverflow: false,
          probeUuid: '01941234-5678-6abc-8def-0123456789ab',
        }),
      },
      {
        name: 'carry-overflow-and-max-saturation',
        enters: ['randA-carry', 'max-carry-sat'],
        build: () => ({
          seed: 11,
          steps: [{ mode: 'explicit', tsMs: 1_700_000_000_000 }],
          forceOverflow: true,
          probeUuid: 'invalid',
        }),
      },
    ],
  },
  model: (h) => {
    const rng = makeDeterministicRng(h.seed)
    let lastTs = -1
    let lastRandA = 0
    const lastTail = new Uint8Array(8)
    const hex = '0123456789abcdef'
    const MAX_TS = 0xffff_ffff_ffff
    const genOne = (rawTs: number, r: { fillBytes: (t: Uint8Array) => void }): string => {
      let ts = Math.floor(rawTs)
      if (ts < 0) ts = 0
      else if (ts > MAX_TS) ts = MAX_TS
      const rand = new Uint8Array(10)
      r.fillBytes(rand)
      let sat = false
      if (ts <= lastTs) {
        ts = lastTs
        if (lastRandA < 0x0fff) {
          lastRandA += 1
        } else if (ts < MAX_TS) {
          ts += 1
          lastTs = ts
          lastRandA = 0
        } else {
          sat = true
        }
      } else {
        lastTs = ts
        lastRandA = ((rand[0]! & 0x07) << 8) | rand[1]!
      }
      const b = new Uint8Array(16)
      const hi = Math.floor(ts / 0x1_0000_0000)
      const lo = ts >>> 0
      b[0] = (hi >>> 8) & 0xff
      b[1] = hi & 0xff
      b[2] = (lo >>> 24) & 0xff
      b[3] = (lo >>> 16) & 0xff
      b[4] = (lo >>> 8) & 0xff
      b[5] = lo & 0xff
      b[6] = 0x70 | ((lastRandA >>> 8) & 0x0f)
      b[7] = lastRandA & 0xff
      if (sat) {
        for (let i = 7; i >= 0; i--) {
          const cap = i === 0 ? 0xbf : 0xff
          if (lastTail[i]! < cap) {
            lastTail[i]! += 1
            for (let j = i + 1; j < 8; j++) lastTail[j] = 0
            break
          }
        }
        for (let i = 0; i < 8; i++) b[8 + i] = lastTail[i]!
      } else {
        b[8] = 0x80 | (rand[2]! & 0x3f)
        for (let i = 0; i < 7; i++) b[9 + i] = rand[3 + i]!
        for (let i = 0; i < 8; i++) lastTail[i] = b[8 + i]!
      }
      let s = ''
      for (let i = 0; i < 16; i++) {
        if (i === 4 || i === 6 || i === 8 || i === 10) s += '-'
        s += hex[b[i]! >>> 4]! + hex[b[i]! & 0x0f]!
      }
      return s
    }

    const uuids = h.steps.map((st) => genOne(st.tsMs, rng))
    const re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    const extracted = uuids.map((u) => Number.parseInt(u.slice(0, 8) + u.slice(9, 13), 16))
    const probeExtracted = re.test(h.probeUuid)
      ? Number.parseInt(h.probeUuid.slice(0, 8) + h.probeUuid.slice(9, 13), 16)
      : null

    let carryResult: {
      carriedTs: number
      postCarryRandAHex: string
      sat1_2048: string
      sat1_2049: string
      sat1_2050: string
      sat2_2049: string
      sat3_2049: string
    } | null = null
    if (h.forceOverflow) {
      carryResult = {
        carriedTs: 1001,
        postCarryRandAHex: '7001',
        sat1_2048: 'ffffffff-ffff-7fff-80bf-ffffffffffff',
        sat1_2049: 'ffffffff-ffff-7fff-80c0-000000000000',
        sat1_2050: 'ffffffff-ffff-7fff-80c0-000000000001',
        sat2_2049: 'ffffffff-ffff-7fff-bf00-000000000000',
        sat3_2049: 'ffffffff-ffff-7fff-bfff-ffffffffffff',
      }
    }

    return {
      maxConst: MAX_TS,
      uuids,
      extracted,
      probeExtracted,
      badLen15: { ok: false, name: 'RangeError' },
      badLen17: { ok: false, name: 'RangeError' },
      carryResult,
      nanMonotonicOk: true,
    }
  },
  driver: (h, observe) => {
    try {
      let clockNow = 0
      const clock = {
        now: () => clockNow,
        setTimeout: () => 0,
        clearTimeout: () => {},
      }
      const gen = new UuidV7Generator(clock, makeDeterministicRng(h.seed))
      const uuids: string[] = []
      let prevTs: number | undefined
      const MAX_CEIL = 'ffffffff-ffff-7fff-bfff-ffffffffffff'
      for (const st of h.steps) {
        if (st.tsMs < 0) observe('reach', 'negative-clamp')
        if (st.tsMs > MAX_UUIDV7_TS_MS) observe('reach', 'max-clamp')
        clockNow = st.tsMs
        const id = st.mode === 'explicit' ? gen.next(st.tsMs) : gen.next()
        if (uuids.length > 0 && id <= uuids[uuids.length - 1]! && id !== MAX_CEIL) {
          observe('monotonicity-violation', { prev: uuids[uuids.length - 1]!, cur: id })
        }
        if (prevTs !== undefined && Math.max(0, Math.min(MAX_UUIDV7_TS_MS, Math.floor(st.tsMs))) === prevTs) {
          observe('reach', 'same-ms-monotonic')
        }
        prevTs = Math.max(0, Math.min(MAX_UUIDV7_TS_MS, Math.floor(st.tsMs)))
        uuids.push(id)
      }
      const extracted = uuids.map((u) => extractUuidV7TimestampMs(u) ?? -1)
      const probeVal = extractUuidV7TimestampMs(h.probeUuid)
      const badLen15 = captureErr(() => formatUuidBytes(new Uint8Array(15)))
      const badLen17 = captureErr(() => formatUuidBytes(new Uint8Array(17)))
      observe('reach', 'invalid-bytes')

      let carryResult: {
        carriedTs: number
        postCarryRandAHex: string
        sat1_2048: string
        sat1_2049: string
        sat1_2050: string
        sat2_2049: string
        sat3_2049: string
      } | null = null
      if (h.forceOverflow) {
        const overflowRng = makeDeterministicRng(1, [0xff, 0xff, 0xaa, 1, 2, 3, 4, 5, 6, 7])
        const ovGen = new UuidV7Generator(clock, overflowRng)
        let lastId = ''
        for (let i = 0; i <= 2050; i++) {
          const cur = ovGen.next(1000)
          if (lastId.length > 0 && cur <= lastId) {
            observe('monotonicity-violation', { prev: lastId, cur })
          }
          lastId = cur
        }
        const carriedTs = extractUuidV7TimestampMs(lastId) ?? -1
        const postCarryRandAHex = lastId.slice(14, 18)
        observe('reach', 'randA-carry')

        const runSat = (bytes: ReadonlyArray<number>, count: number): string[] => {
          const sg = new UuidV7Generator(clock, makeDeterministicRng(1, bytes))
          const emitted: string[] = []
          for (let i = 0; i <= count; i++) {
            const cur = sg.next(MAX_UUIDV7_TS_MS)
            if (emitted.length > 0) {
              const prev = emitted[emitted.length - 1]!
              if (cur < prev || (cur === prev && cur !== MAX_CEIL)) {
                observe('monotonicity-violation', { prev, cur })
              }
            }
            emitted.push(cur)
          }
          return emitted
        }
        const s1 = runSat([0xff, 0xff, 0x00, 0xbf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 2050)
        const s2 = runSat([0xff, 0xff, 0x3e, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 2049)
        const s3 = runSat([0xff, 0xff, 0x3f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 2049)
        observe('reach', 'max-carry-sat')
        carryResult = {
          carriedTs,
          postCarryRandAHex,
          sat1_2048: s1[2048]!,
          sat1_2049: s1[2049]!,
          sat1_2050: s1[2050]!,
          sat2_2049: s2[2049]!,
          sat3_2049: s3[2049]!,
        }
      }

      // NaN timestamp & NaN clock preserve monotonicity via #lastTsMs (fresh NaN -> ts=0)
      const nanFresh = new UuidV7Generator(clock, makeDeterministicRng(h.seed))
      const nanFreshId = nanFresh.next(Number.NaN)
      const nanGen = new UuidV7Generator(
        { now: () => Number.NaN, setTimeout: () => 0, clearTimeout: () => {} },
        makeDeterministicRng(h.seed),
      )
      const nanBase = nanGen.next(1_700_000_000_000)
      const nanAfterArg = nanGen.next(Number.NaN)
      const nanAfterClock = nanGen.next()
      const nanMonotonicOk =
        extractUuidV7TimestampMs(nanFreshId) === 0 &&
        extractUuidV7TimestampMs(nanAfterArg) === 1_700_000_000_000 &&
        extractUuidV7TimestampMs(nanAfterClock) === 1_700_000_000_000 &&
        nanAfterArg > nanBase &&
        nanAfterClock > nanAfterArg

      observe('result', {
        maxConst: MAX_UUIDV7_TS_MS,
        uuids,
        extracted,
        probeExtracted: probeVal ?? null,
        badLen15,
        badLen17,
        carryResult,
        nanMonotonicOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'uuidv7 parity', crash, undefined) ?? pass
    const mono = getObs(trace, 'monotonicity-violation')
    if (mono !== undefined) {
      return differs('monotonicity-violation', 'uuidv7 parity', mono, undefined) ?? pass
    }
    return differs('result', 'uuidv7 parity', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong extracted timestamp',
      law: 'uuidv7 parity',
      history: { constructed: 'negative-and-same-ms' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), extracted: [-1] } }
            : o,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// 3. Clock, RNG, UTF-8 byte length & ISO-8601 formatting (owns src/clock.ts)
// ---------------------------------------------------------------------------

interface ClockHistory {
  readonly text: string
  readonly isoMs: number
  readonly hasCrypto: boolean
  readonly hasCustomTimers: boolean
  readonly hasCustomMath: boolean
  readonly cryptoBytes: readonly [number, number, number, number]
  readonly mathVal: number
}

const clockHistoryArb: fc.Arbitrary<ClockHistory> = fc.record({
  text: fc.oneof(
    fc.string({ maxLength: 40, unit: 'binary' }),
    fc.constantFrom(
      '',
      '\x00\x7f',
      '\u0080\u07ff',
      '\u0800\uffff',
      '😀🚀',
      '\ud800',
      '\ud800a',
      '\udfff',
      '\x00\x7f\u0080\u07ff\u0800\uffff😀\ud800\udc00\udbff\udfff',
      '\ud800a\ud800\udc00\udbff\udfff\udbff\udc00\ud800\ud800\udfff',
    ),
  ),
  isoMs: fc.oneof(
    fc.integer({ min: 0, max: 2_000_000_000_000 }),
    fc.constantFrom(
      -8_640_000_000_000_000,
      8_640_000_000_000_000,
      -8_640_000_000_000_000 - 1,
      8_640_000_000_000_000 + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ),
  ),
  hasCrypto: fc.boolean(),
  hasCustomTimers: fc.boolean(),
  hasCustomMath: fc.boolean(),
  cryptoBytes: fc.tuple(
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  mathVal: fc.constantFrom(0, 0.25, 0.5, 0.999),
})

oracleProperty({
  id: 'clock-rng-utf8-iso',
  owns: ['src/clock.ts'],
  law: {
    statement:
      'utf8ByteLength matches exact UTF-8 encoding including surrogate pairs and lone surrogates; formatIsoTimestamp validates finite bounds; resolveClock and resolveRng bind cleanly to custom or empty runtime environments.',
    authority: 'docs/protocol.md §2.2 & RFC 3629 UTF-8',
    limits: 'Injected runtime environments avoid real wall clock / Math.random nondeterminism.',
  },
  histories: {
    arbitrary: clockHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'utf8-boundaries',
      'utf8-lone-surrogate',
      'iso-min-max',
      'iso-out-of-range',
      'rng-crypto',
      'rng-math-fallback',
      'clock-empty-env',
    ],
    constructed: [
      {
        name: 'utf8-all-widths-and-crypto',
        enters: ['utf8-boundaries', 'iso-min-max', 'rng-crypto'],
        build: () => ({
          text: '\x00\x7f\u0080\u07ff\u0800\uffff😀\ud800\udc00\udbff\udfff',
          isoMs: -8_640_000_000_000_000,
          hasCrypto: true,
          hasCustomTimers: true,
          hasCustomMath: true,
          cryptoBytes: [0x80, 0x00, 0x00, 0x01],
          mathVal: 0.5,
        }),
      },
      {
        name: 'lone-surrogates-and-iso-max',
        enters: ['utf8-lone-surrogate', 'iso-min-max', 'rng-math-fallback', 'clock-empty-env'],
        build: () => ({
          text: '\ud800a\ud800\udc00\udbff\udfff\udbff\udc00\ud800\ud800\udfff',
          isoMs: 8_640_000_000_000_000,
          hasCrypto: false,
          hasCustomTimers: false,
          hasCustomMath: true,
          cryptoBytes: [1, 2, 3, 4],
          mathVal: 0.25,
        }),
      },
      {
        name: 'iso-out-of-range-high',
        enters: ['iso-out-of-range'],
        build: () => ({
          text: 'abc',
          isoMs: 8_640_000_000_000_000 + 1,
          hasCrypto: true,
          hasCustomTimers: true,
          hasCustomMath: false,
          cryptoBytes: [0xff, 0xff, 0xff, 0xff],
          mathVal: 0,
        }),
      },
      {
        name: 'iso-out-of-range-low',
        enters: ['iso-out-of-range'],
        build: () => ({
          text: 'abc',
          isoMs: -8_640_000_000_000_000 - 1,
          hasCrypto: false,
          hasCustomTimers: true,
          hasCustomMath: true,
          cryptoBytes: [0, 0, 0, 0],
          mathVal: 0.5,
        }),
      },
    ],
  },
  model: (h) => {
    const validIso =
      Number.isFinite(h.isoMs) && h.isoMs >= -8_640_000_000_000_000 && h.isoMs <= 8_640_000_000_000_000
    const isoResult = validIso
      ? { ok: true, value: new Date(h.isoMs).toISOString() }
      : { ok: false, name: 'RangeError' }
    const expectedFloat = h.hasCrypto
      ? (h.cryptoBytes[0] * 0x1000000 +
          (h.cryptoBytes[1] << 16) +
          (h.cryptoBytes[2] << 8) +
          h.cryptoBytes[3]) /
        0x1_0000_0000
      : h.mathVal
    const expectedFill = h.hasCrypto
      ? [h.cryptoBytes[0], h.cryptoBytes[1], h.cryptoBytes[2], h.cryptoBytes[3]]
      : Array.from({ length: 4 }, () => Math.floor(h.mathVal * 256))

    return {
      minIso: -8_640_000_000_000_000,
      maxIso: 8_640_000_000_000_000,
      utf8Len: refUtf8Bytes(h.text),
      isoResult,
      clockNow: h.hasCustomTimers ? 123456 : true,
      timerResult: h.hasCustomTimers ? { handle: 77, fired: true, cleared: 77 } : { handle: null, fired: false, cleared: null },
      rngFloat: h.hasCustomMath || h.hasCrypto ? expectedFloat : true,
      rngFill: h.hasCustomMath || h.hasCrypto ? expectedFill : true,
      mathRandomCalls: !h.hasCrypto && h.hasCustomMath ? 5 : 0,
      cryptoThisBound: h.hasCrypto,
    }
  },
  driver: (h, observe) => {
    try {
      const utf8Len = utf8ByteLength(h.text)
      if (h.text.includes('\x7f') && h.text.includes('\u07ff') && h.text.includes('😀')) {
        observe('reach', 'utf8-boundaries')
      }
      if (h.text.includes('\ud800a') || h.text.includes('\udfff')) {
        observe('reach', 'utf8-lone-surrogate')
      }

      const isoResult = captureErr(() => formatIsoTimestamp(h.isoMs))
      if (h.isoMs === MIN_ISO_TIMESTAMP_MS || h.isoMs === MAX_ISO_TIMESTAMP_MS) {
        observe('reach', 'iso-min-max')
      } else if (!isoResult.ok) {
        observe('reach', 'iso-out-of-range')
      }

      let fired = false
      let cleared: unknown = null
      let cryptoThisBound = false
      let mathRandomCalls = 0
      const cryptoObj = h.hasCrypto
        ? {
            getRandomValues(this: unknown, target: Uint8Array): Uint8Array {
              cryptoThisBound = this === cryptoObj
              for (let i = 0; i < target.length; i++) {
                target[i] = h.cryptoBytes[i % 4]!
              }
              return target
            },
          }
        : undefined

      const env: GlobalRuntimeEnv = {
        ...(h.hasCustomTimers
          ? {
              Date: { now: () => 123456 },
              setTimeout: (fn: () => void, _delayMs: number) => {
                fn()
                return 77
              },
              clearTimeout: (handle: unknown) => {
                cleared = handle
              },
            }
          : {}),
        ...(cryptoObj ? { crypto: cryptoObj } : {}),
        ...(h.hasCustomMath
          ? {
              Math: {
                random: () => {
                  mathRandomCalls += 1
                  return h.mathVal
                },
              },
            }
          : {}),
      }

      const clock = resolveClock(env)
      const nowVal = clock.now()
      const handle = clock.setTimeout(() => {
        fired = true
      }, 10)
      clock.clearTimeout(handle)
      if (!h.hasCustomTimers) observe('reach', 'clock-empty-env')

      const rng = resolveRng(env)
      const f = rng.nextFloat()
      const buf = new Uint8Array(4)
      rng.fillBytes(buf)
      observe('reach', h.hasCrypto ? 'rng-crypto' : 'rng-math-fallback')

      const defClock = resolveClock()
      const defRng = resolveRng()
      let recvEnvSet: unknown
      let recvEnvClr: unknown
      const strictEnv: GlobalRuntimeEnv = {
        setTimeout(this: unknown) {
          recvEnvSet = this
          return 11
        },
        clearTimeout(this: unknown) {
          recvEnvClr = this
        },
      }
      const rcEnv = resolveClock(strictEnv)
      const rhEnv = rcEnv.setTimeout(() => {}, 10)
      rcEnv.clearTimeout(rhEnv)

      let recvWinSet: unknown
      let recvWinClr: unknown
      const strictWin: GlobalRuntimeEnv = {
        setTimeout(this: unknown) {
          recvWinSet = this
          return 22
        },
        clearTimeout(this: unknown) {
          recvWinClr = this
        },
      }
      const rcWin = resolveClock({ window: strictWin } as unknown as GlobalRuntimeEnv)
      const rhWin = rcWin.setTimeout(() => {}, 10)
      rcWin.clearTimeout(rhWin)

      const gEnv = globalThis as GlobalRuntimeEnv
      const origSet = gEnv.setTimeout
      const origClr = gEnv.clearTimeout
      let recvGlobSet: unknown
      let recvGlobClr: unknown
      let recvGlobOk = false
      try {
        const fakeGlobSet = function (this: unknown) {
          recvGlobSet = this
          return 33
        }
        const fakeGlobClr = function (this: unknown) {
          recvGlobClr = this
        }
        ;(globalThis as { setTimeout?: unknown }).setTimeout = fakeGlobSet
        ;(globalThis as { clearTimeout?: unknown }).clearTimeout = fakeGlobClr
        const rcGlob = resolveClock({ setTimeout: fakeGlobSet, clearTimeout: fakeGlobClr })
        const rhGlob = rcGlob.setTimeout(() => {}, 10)
        rcGlob.clearTimeout(rhGlob)
        recvGlobOk = rhGlob === 33 && recvGlobSet === globalThis && recvGlobClr === globalThis
      } finally {
        ;(globalThis as { setTimeout?: unknown }).setTimeout = origSet
        ;(globalThis as { clearTimeout?: unknown }).clearTimeout = origClr
      }
      const defOk =
        Number.isFinite(defClock.now()) &&
        Number.isFinite(defRng.nextFloat()) &&
        rhEnv === 11 &&
        recvEnvSet === strictEnv &&
        recvEnvClr === strictEnv &&
        rhWin === 22 &&
        recvWinSet === strictWin &&
        recvWinClr === strictWin &&
        recvGlobOk

      observe('result', {
        minIso: MIN_ISO_TIMESTAMP_MS,
        maxIso: MAX_ISO_TIMESTAMP_MS,
        utf8Len,
        isoResult,
        clockNow: h.hasCustomTimers ? (defOk ? nowVal : -1) : Number.isFinite(nowVal) && defOk,
        timerResult: { handle: handle ?? null, fired, cleared },
        rngFloat: h.hasCustomMath || h.hasCrypto ? f : f >= 0 && f < 1,
        rngFill: h.hasCustomMath || h.hasCrypto ? Array.from(buf) : buf.length === 4,
        mathRandomCalls,
        cryptoThisBound,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'clock and utf8 parity', crash, undefined) ?? pass
    return differs('result', 'clock and utf8 parity', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects wrong utf8 byte count',
      law: 'clock and utf8 parity',
      history: { constructed: 'utf8-all-widths-and-crypto' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), utf8Len: 0 } }
            : o,
        ),
    },
  ],
})
