import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main as runCliMain } from '../cli.js';
import { E2EAssertionError } from '../harness/assertions.js';
import type { HttpResponse } from '../harness/http-client.js';
import { CliConfigError, runSuite } from '../harness/runner.js';
import { getAllTests, validateRegistry } from '../registry.js';
import {
  SQL_SECRET_TABLES,
  assertConversionRateMatches,
  assertSqlQueryResponse,
  buildMcpToolArgs,
  extractCohortsList,
  extractEventsPage,
  extractGroupsPage,
  extractHealthTelemetry,
  extractIngestAck,
  extractPersonDetail,
  extractPersonsPage,
  extractSqlSchemaTables,
  getSqlCell,
  parseMcpToolJson,
  pollUntil,
  recentPastIso,
  utcNoonIso,
} from '../tiers/helpers.js';
import { TIER1_TESTS_BY_AREA, tier1Tests } from '../tiers/tier1/index.js';
import {
  FEATURE_AREA_IDS,
  FEATURE_AREA_META,
  type E2ETestCase,
  type FeatureAreaId,
  type TestRequirements,
} from '../tiers/types.js';

const EXPECTED_AREA_COUNTS: Readonly<Record<FeatureAreaId, number>> = {
  'FA-01': 5,
  'FA-02': 5,
  'FA-03': 5,
  'FA-04': 7,
  'FA-05': 5,
  'FA-06': 5,
  'FA-07': 5,
  'FA-08': 5,
  'FA-09': 6,
  'FA-10': 5,
  'FA-11': 5,
  'FA-12': 5,
  'FA-13': 5,
};

const VALID_REQ_KEYS = new Set<keyof TestRequirements>([
  'requiresServer',
  'requiresDocker',
  'requiresPostgres',
  'requiresS3Mock',
  'requiresSdkBuild',
  'requiresDashboardDist',
  'isolatedServer',
]);

function makeFakeHttpResponse(
  status: number,
  json: unknown,
  headersInit: Record<string, string> = { 'content-type': 'application/json' },
): HttpResponse {
  const text = json === undefined ? '' : JSON.stringify(json);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headersInit),
    rawBody: Buffer.from(text, 'utf8'),
    text,
    json,
    durationMs: 12,
    setCookies: [],
  };
}

// =============================================================================
// Block A: Structural, Coverage, Metadata & Anti-Stub Contract Verification
// =============================================================================

describe('Tier 1 Registry Structure, Coverage & Anti-Stub Contract', () => {
  it('registers exact 68 Tier 1 tests (>= 65 floor) passing validateRegistry', () => {
    const allTests = getAllTests();
    expect(() => validateRegistry(allTests)).not.toThrow();

    const tier1 = allTests.filter((t) => t.tier === 1);
    expect(tier1Tests.length).toBe(68);
    expect(tier1.length).toBe(68);
    expect(tier1.length).toBeGreaterThanOrEqual(65);
  });

  it('meets >= 5 minimum per Feature Area across all 13 areas (FA-01..FA-13)', () => {
    const allTier1 = getAllTests().filter((t) => t.tier === 1);
    for (const fa of FEATURE_AREA_IDS) {
      const areaTests = allTier1.filter((t) => t.featureArea === fa);
      expect(areaTests.length, `${fa} must meet tier1Min`).toBeGreaterThanOrEqual(
        FEATURE_AREA_META[fa].tier1Min,
      );
      expect(areaTests.length, `${fa} count matches expected`).toBe(EXPECTED_AREA_COUNTS[fa]);
      expect(TIER1_TESTS_BY_AREA[fa].length, `${fa} barrel count matches`).toBe(areaTests.length);
    }
  });

  it('enforces 100% unique IDs, strict T1-FA##-## regex, and Feature Area prefix alignment', () => {
    const seen = new Set<string>();
    const idPattern = /^T1-FA(0[1-9]|1[0-3])-\d{2}$/;

    for (const test of tier1Tests) {
      expect(seen.has(test.id), `Duplicate ID: ${test.id}`).toBe(false);
      seen.add(test.id);
      expect(test.id).toMatch(idPattern);

      const expectedPrefix = `T1-${test.featureArea.replace('-', '')}-`;
      expect(
        test.id.startsWith(expectedPrefix),
        `Test ${test.id} must start with ${expectedPrefix} for featureArea ${test.featureArea}`,
      ).toBe(true);
    }
    expect(seen.size).toBe(tier1Tests.length);
  });

  it('covers all 26 PROJECT.md Feature Inventory items (#1..#26) across Tier 1', () => {
    const covered = new Set<number>();
    for (const test of tier1Tests) {
      for (const feat of test.projectFeatures) {
        covered.add(feat);
      }
    }
    const missing: number[] = [];
    for (let f = 1; f <= 26; f++) {
      if (!covered.has(f)) {
        missing.push(f);
      }
    }
    expect(missing, 'Missing PROJECT.md features across Tier 1').toEqual([]);
  });

  it('validates metadata completeness, feature overlap, and TestRequirements declarations', () => {
    const byId = new Map(tier1Tests.map((t) => [t.id, t]));

    for (const test of tier1Tests) {
      expect(test.name.trim().length, `${test.id} name length`).toBeGreaterThanOrEqual(8);
      expect(test.description.trim().length, `${test.id} description length`).toBeGreaterThanOrEqual(
        15,
      );
      expect(test.projectFeatures.length, `${test.id} projectFeatures`).toBeGreaterThan(0);

      const metaFeatures = new Set(FEATURE_AREA_META[test.featureArea].projectFeatures);
      const hasOverlap = test.projectFeatures.some((f) => metaFeatures.has(f));
      expect(
        hasOverlap,
        `${test.id} projectFeatures [${test.projectFeatures.join(',')}] must overlap ${test.featureArea}`,
      ).toBe(true);

      for (const [k, v] of Object.entries(test.requirements)) {
        expect(VALID_REQ_KEYS.has(k as keyof TestRequirements), `${test.id} unknown req ${k}`).toBe(
          true,
        );
        if (v !== undefined) {
          expect(typeof v, `${test.id} req ${k} must be boolean`).toBe('boolean');
        }
      }
    }

    // Special infra requirements check
    for (const id of ['T1-FA07-01', 'T1-FA07-02', 'T1-FA07-03', 'T1-FA07-04', 'T1-FA07-05']) {
      expect(byId.get(id)?.requirements.requiresPostgres).toBe(true);
    }
    for (const id of ['T1-FA08-01', 'T1-FA08-02', 'T1-FA08-03', 'T1-FA08-04', 'T1-FA08-05']) {
      expect(byId.get(id)?.requirements.requiresSdkBuild).toBe(true);
    }
    for (const id of ['T1-FA09-05', 'T1-FA11-05', 'T1-FA13-02', 'T1-FA13-03', 'T1-FA13-04']) {
      expect(byId.get(id)?.requirements.isolatedServer, `${id} isolatedServer`).toBe(true);
    }
    expect(byId.get('T1-FA12-04')?.requirements.requiresDashboardDist).toBe(true);
    expect(byId.get('T1-FA13-05')?.requirements.requiresDocker).toBe(true);
    expect(byId.get('T1-FA13-05')?.requirements.requiresServer).toBe(false);
  });

  it('enforces genuine non-stub AsyncFunction handlers with awaits and assertions on all 68 tests', () => {
    for (const test of tier1Tests) {
      expect(test.run.constructor.name, `${test.id} must be async`).toBe('AsyncFunction');
      const src = Function.prototype.toString.call(test.run);
      expect(src.length, `${test.id} body must be substantive`).toBeGreaterThanOrEqual(120);
      expect(src, `${test.id} must contain no stub markers`).not.toMatch(
        /\b(TODO|FIXME|STUB|NOT_IMPLEMENTED)\b/i,
      );
      expect(src, `${test.id} must await real operations`).toMatch(/\bawait\b/);
      expect(src, `${test.id} must execute real assertions`).toMatch(/\bassert(?:[A-Z]\w*)?\s*\)?\s*\(/);
    }
  });

  it('rejects unknown or non-boolean requirements in validateRegistry', () => {
    const sample = tier1Tests[0];
    expect(sample).toBeDefined();
    const badKeyTest = {
      ...sample,
      id: 'T1-FA01-99',
      requirements: { bogusFlag: true } as unknown as TestRequirements,
    } as E2ETestCase;
    expect(() => validateRegistry([badKeyTest])).toThrow(CliConfigError);

    const badTypeTest = {
      ...sample,
      id: 'T1-FA01-98',
      requirements: { requiresServer: 'yes' } as unknown as TestRequirements,
    } as E2ETestCase;
    expect(() => validateRegistry([badTypeTest])).toThrow(CliConfigError);
  });
});

// =============================================================================
// Block B: Shared Helpers Unit Verification (tiers/helpers.ts)
// =============================================================================

describe('Shared Tier Helpers (tiers/helpers.ts)', () => {
  it('pollUntil retries until predicate passes, times out loudly, and honors AbortSignal', async () => {
    let attempts = 0;
    const val = await pollUntil(
      async () => {
        attempts += 1;
        return attempts;
      },
      (n) => n >= 3,
      { description: 'attempts >= 3', timeoutMs: 1_000, intervalMs: 10 },
    );
    expect(val).toBe(3);

    await expect(
      pollUntil(async () => 0, (n) => n === 1, {
        description: 'never satisfied',
        timeoutMs: 80,
        intervalMs: 15,
      }),
    ).rejects.toThrow(E2EAssertionError);

    const ac = new AbortController();
    ac.abort();
    await expect(
      pollUntil(async () => 0, () => false, {
        signal: ac.signal,
        description: 'pre-aborted',
        timeoutMs: 1_000,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/aborted/i);
  });

  it('utcNoonIso and recentPastIso guarantee strictly past timestamps without UTC midnight rollover', () => {
    // utcNoonIso rejects daysAgo < 1
    expect(() => utcNoonIso(0)).toThrow(E2EAssertionError);

    const refMidnightPlus2s = Date.parse('2026-12-21T00:00:02.000Z');
    const noon1d = utcNoonIso(1, 0, refMidnightPlus2s);
    expect(noon1d).toBe('2026-12-20T12:00:00.000Z');
    expect(Date.parse(noon1d)).toBeLessThan(refMidnightPlus2s);

    // recentPastIso called 2 seconds after UTC midnight requesting 45s ago must stay in 2026-12-21!
    const safeRecent = recentPastIso(45, refMidnightPlus2s);
    expect(safeRecent.startsWith('2026-12-21T')).toBe(true);
    expect(Date.parse(safeRecent)).toBeLessThan(refMidnightPlus2s);
  });

  it('recentPastIso preserves strict chronological monotonicity across UTC midnight, transition window, midday, and +50ms', () => {
    // 1. 00:00:50Z (T1-FA11-03 3-step funnel 90s -> 60s -> 30s)
    const base50s = Date.parse('2026-12-21T00:00:50.000Z');
    const t90 = Date.parse(recentPastIso(90, base50s));
    const t60 = Date.parse(recentPastIso(60, base50s));
    const t30 = Date.parse(recentPastIso(30, base50s));
    expect(t90).toBeLessThan(t60);
    expect(t60).toBeLessThan(t30);
    expect(t30).toBeLessThan(base50s);

    // 2. 00:00:20Z (T1-FA02-01 identity sequence 30s -> 25s -> 15s -> 10s)
    const base20s = Date.parse('2026-12-21T00:00:20.000Z');
    const i30 = Date.parse(recentPastIso(30, base20s));
    const i25 = Date.parse(recentPastIso(25, base20s));
    const i15 = Date.parse(recentPastIso(15, base20s));
    const i10 = Date.parse(recentPastIso(10, base20s));
    expect(i30).toBeLessThan(i25);
    expect(i25).toBeLessThan(i15);
    expect(i15).toBeLessThan(i10);
    expect(i10).toBeLessThan(base20s);

    // 3. Midday 12:00:00Z (sub-second 0.2s ago must stay after 1s ago without backward jump)
    const baseNoon = Date.parse('2026-12-21T12:00:00.000Z');
    const m1 = Date.parse(recentPastIso(1, baseNoon));
    const m02 = Date.parse(recentPastIso(0.2, baseNoon));
    expect(m1).toBeLessThan(m02);
    expect(m02).toBeLessThan(baseNoon);
    expect(m02).toBeGreaterThanOrEqual(baseNoon - 1_000);

    // 4. 00:00:00.050Z (50ms past UTC midnight must never emit a future timestamp)
    const base50ms = Date.parse('2026-12-21T00:00:00.050Z');
    const at50ms = recentPastIso(30, base50ms);
    expect(at50ms.startsWith('2026-12-21T')).toBe(true);
    expect(Date.parse(at50ms)).toBeLessThanOrEqual(base50ms);

    // 5. Exact UTC midnight 00:00:00.000Z
    const base0ms = Date.parse('2026-12-21T00:00:00.000Z');
    const at0ms = recentPastIso(30, base0ms);
    expect(at0ms.startsWith('2026-12-21T')).toBe(true);
    expect(Date.parse(at0ms)).toBeLessThanOrEqual(base0ms);

    // 6. Sweep every second from 00:00:01Z to 00:02:15Z (spanning compressed -> linear transition)
    const midnight = Date.parse('2026-12-21T00:00:00.000Z');
    for (let sec = 1; sec <= 135; sec++) {
      const b = midnight + sec * 1_000;
      const funnel = [90, 60, 30].map((s) => recentPastIso(s, b));
      for (const iso of funnel) {
        expect(iso.startsWith('2026-12-21T'), `sec=${sec} iso=${iso}`).toBe(true);
        expect(Date.parse(iso), `sec=${sec} iso=${iso}`).toBeLessThan(b);
      }
      expect(Date.parse(funnel[0] as string), `sec=${sec} t90<t60`).toBeLessThan(
        Date.parse(funnel[1] as string),
      );
      expect(Date.parse(funnel[1] as string), `sec=${sec} t60<t30`).toBeLessThan(
        Date.parse(funnel[2] as string),
      );

      const ident = [30, 25, 15, 10].map((s) => Date.parse(recentPastIso(s, b)));
      expect(ident[0] as number, `sec=${sec} i30<i25`).toBeLessThan(ident[1] as number);
      expect(ident[1] as number, `sec=${sec} i25<i15`).toBeLessThan(ident[2] as number);
      expect(ident[2] as number, `sec=${sec} i15<i10`).toBeLessThan(ident[3] as number);
    }
  });

  it('throws E2EAssertionError (never SyntaxError) on malformed stringified properties JSON in person & group rows', () => {
    // Valid stringified properties JSON parses cleanly
    const validPerson = extractPersonsPage(
      makeFakeHttpResponse(200, {
        persons: [
          { id: 'p1', distinct_ids: ['u1'], is_identified: true, properties: '{"plan":"pro"}' },
        ],
      }),
      'valid stringified person',
    );
    expect(validPerson.items[0]?.properties['plan']).toBe('pro');

    const validGroup = extractGroupsPage(
      makeFakeHttpResponse(200, {
        groups: [{ group_type: 'company', group_key: 'acme', properties: '{"seats":25}' }],
      }),
      'valid stringified group',
    );
    expect(validGroup.items[0]?.properties['seats']).toBe(25);

    // Malformed JSON string in person list/detail throws E2EAssertionError (not SyntaxError)
    expect(() =>
      extractPersonsPage(
        makeFakeHttpResponse(200, {
          persons: [{ id: 'p2', distinct_ids: ['u2'], is_identified: false, properties: '{bad' }],
        }),
        'malformed person page',
      ),
    ).toThrow(E2EAssertionError);

    expect(() =>
      extractPersonDetail(
        makeFakeHttpResponse(200, {
          id: 'p2',
          distinct_ids: ['u2'],
          is_identified: false,
          properties: '[1,2,3]',
        }),
        'non-object person detail',
      ),
    ).toThrow(E2EAssertionError);

    // Malformed JSON string in group list throws E2EAssertionError (not SyntaxError)
    expect(() =>
      extractGroupsPage(
        makeFakeHttpResponse(200, {
          groups: [{ group_type: 'company', group_key: 'badco', properties: '{not-json' }],
        }),
        'malformed group page',
      ),
    ).toThrow(E2EAssertionError);

    expect(() =>
      extractGroupsPage(
        makeFakeHttpResponse(200, {
          groups: [{ group_type: 'company', group_key: 'arr', properties: '[]' }],
        }),
        'non-object group page',
      ),
    ).toThrow(E2EAssertionError);
  });

  it('parses canonical ingest, explorer, cohort, SQL, health, and MCP payloads & rejects invalid shapes', () => {
    const ack = extractIngestAck(
      makeFakeHttpResponse(202, { accepted: 3, deduplicated: 1, warnings: [] }),
      'ack',
    );
    expect(ack).toEqual({ accepted: 3, deduplicated: 1, warnings: [] });
    expect(() =>
      extractIngestAck(makeFakeHttpResponse(200, { accepted: 1, deduplicated: 0 }), 'bad status'),
    ).toThrow(E2EAssertionError);

    const eventsPage = extractEventsPage(
      makeFakeHttpResponse(200, {
        events: [
          {
            uuid: 'u-1',
            event: '$pageview',
            distinct_id: 'd1',
            timestamp: '2026-12-20T12:00:00.000Z',
            properties: { $session_id: 's1', $groups: { company: 'acme' } },
          },
        ],
        next_cursor: 'cur_2',
      }),
      'events',
    );
    expect(eventsPage.items.length).toBe(1);
    expect(eventsPage.items[0]?.session_id).toBe('s1');
    expect(eventsPage.items[0]?.groups?.['company']).toBe('acme');
    expect(eventsPage.nextCursor).toBe('cur_2');

    const personsPage = extractPersonsPage(
      makeFakeHttpResponse(200, {
        persons: [{ id: 42, distinct_ids: ['d1'], is_identified: true, properties: { plan: 'pro' } }],
      }),
      'persons',
    );
    expect(personsPage.items[0]?.id).toBe('42');

    const groupsPage = extractGroupsPage(
      makeFakeHttpResponse(200, {
        groups: [{ group_type: 'company', group_key: 'acme', properties: { seats: 10 } }],
      }),
      'groups',
    );
    expect(groupsPage.items[0]?.group_key).toBe('acme');

    const cohorts = extractCohortsList(
      makeFakeHttpResponse(200, { cohorts: [{ id: 7, name: 'Pro', is_static: false, count: 2 }] }),
      'cohorts',
    );
    expect(cohorts[0]?.id).toBe('7');

    expect(() => assertConversionRateMatches(0.5, 0.5, 0.01, 'fraction')).not.toThrow();
    expect(() => assertConversionRateMatches(50.0, 0.5, 0.01, 'percent')).not.toThrow();
    expect(() => assertConversionRateMatches(0.9, 0.5, 0.01, 'mismatch')).toThrow(E2EAssertionError);

    const schema = extractSqlSchemaTables(
      {
        tables: [{ name: 'persons', columns: ['id'] }],
        views: [{ name: 'events_v', columns: [{ name: 'event_name' }, { name: 'props_json' }] }],
      },
      'schema',
    );
    expect(schema.map((t) => t.name)).toEqual(['persons', 'events_v']);
    expect(() => extractSqlSchemaTables({ tables: [] }, 'empty')).toThrow(E2EAssertionError);

    const sqlRes = assertSqlQueryResponse(
      makeFakeHttpResponse(200, {
        columns: ['event_name', 'cnt'],
        rows: [['signup', 4]],
        truncated: false,
        elapsed_ms: 3,
      }),
      'sql',
    );
    expect(getSqlCell(sqlRes.columns, sqlRes.rows[0], 'CNT', 'cell')).toBe(4);
    expect(() => getSqlCell(sqlRes.columns, sqlRes.rows[0], 'missing', 'cell')).toThrow(
      E2EAssertionError,
    );

    const health = extractHealthTelemetry(
      {
        memory: { rss_bytes: 32_000_000 },
        storage: { core_db_bytes: 65_536, events_db_bytes: 131_072, wal_bytes: 4_096 },
        ingest: { events_per_sec: 10, queue_depth: 0 },
        query_latency: { p50_ms: 4, p95_ms: 12, p99_ms: 25 },
        tigris: { put_count: 2, get_count: 1, storage_bytes: 1024 },
        backup: { last_status: 'ok' },
        cost: { projected_monthly_usd: 3.28 },
      },
      'health',
    );
    expect(health.projectedMonthlyCostUsd).toBe(3.28);
    expect(() => extractHealthTelemetry({ memory: { rss_bytes: 10 } }, 'incomplete')).toThrow(
      E2EAssertionError,
    );

    const adaptedArgs = buildMcpToolArgs(
      {
        name: 'run_funnel_query',
        inputSchema: {
          type: 'object',
          properties: {
            project_id: { type: 'string' },
            steps: { type: 'array', items: { type: 'string' } },
            window_hours: { type: 'number' },
          },
        },
      },
      { steps: [{ event: 'a' }, { event: 'b' }], window_seconds: 7200 },
      'proj_123',
    );
    expect(adaptedArgs).toEqual({
      project_id: 'proj_123',
      steps: ['a', 'b'],
      window_hours: 2,
    });

    expect(
      parseMcpToolJson({ content: [{ type: 'text', text: '{"ok":true}' }] }, 'mcp'),
    ).toEqual({ ok: true });
    expect(() =>
      parseMcpToolJson({ isError: true, content: [{ type: 'text', text: 'boom' }] }, 'mcp err'),
    ).toThrow(E2EAssertionError);
  });
});

// =============================================================================
// Block C: CLI --list --tier 1 --json Integration Check
// =============================================================================

describe('CLI --list --tier 1 --json Integration', () => {
  it('returns exit 0 with exact total=68 and byTier["1"]=68', async () => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCliMain(['--list', '--tier', '1', '--json'], {
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: (chunk) => {
        stderr += chunk;
      },
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const parsed = JSON.parse(stdout) as {
      schemaVersion: number;
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
      tests: Array<{ id: string; featureArea: FeatureAreaId }>;
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.total).toBe(68);
    expect(parsed.byTier['1']).toBe(68);
    expect(parsed.tests.length).toBe(68);

    for (const fa of FEATURE_AREA_IDS) {
      const count = parsed.tests.filter((t) => t.featureArea === fa).length;
      expect(count, `CLI list ${fa}`).toBeGreaterThanOrEqual(5);
    }
  });
});

// =============================================================================
// Block D: Live Stateful In-Process HTTP Mock Proof (Conforming vs Broken)
// =============================================================================

type MockMode = 'conforming' | 'broken';

interface StoredKeyRecord {
  readonly id: string;
  readonly projectId: string;
  readonly kind: 'public' | 'secret' | 'mcp';
  readonly raw: string;
  readonly prefix: string;
  revoked: boolean;
}

interface StoredFlagRecord {
  key: string;
  name: string;
  active: boolean;
  filters: Record<string, unknown>;
}

interface StoredEventRecord {
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly seq?: number;
  readonly properties: Record<string, unknown>;
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks);
  const enc = (req.headers['content-encoding'] ?? '').toLowerCase();
  if (enc === 'gzip') {
    return Buffer.from(zlib.gunzipSync(raw));
  }
  if (enc === 'zstd') {
    return Buffer.from(zlib.zstdDecompressSync(raw));
  }
  return raw;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', String(body.length));
  res.end(body);
}

async function createTier1ContractMockServer(): Promise<{
  readonly baseUrl: string;
  setMode(mode: MockMode): void;
  close(): Promise<void>;
}> {
  let mode: MockMode = 'conforming';
  let projSeq = 0;
  let keySeq = 0;

  const activeSessions = new Map<string, string>(); // token -> email
  const projects = new Map<string, { readonly id: string; readonly name: string }>();
  const keysByRaw = new Map<string, StoredKeyRecord>();
  const keysById = new Map<string, StoredKeyRecord>();
  const eventsByProject = new Map<string, StoredEventRecord[]>();
  const dedupByProject = new Map<string, Set<string>>();
  const flagsByProject = new Map<string, Map<string, StoredFlagRecord>>();

  const extractSessionToken = (req: http.IncomingMessage): string | undefined => {
    const cookieHeader = req.headers.cookie ?? '';
    for (const part of cookieHeader.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith('ratata_session=')) {
        return trimmed.slice('ratata_session='.length);
      }
    }
    return undefined;
  };

  const authenticateAdmin = (req: http.IncomingMessage): boolean => {
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Bearer ')) {
      const tok = auth.slice('Bearer '.length).trim();
      const rec = keysByRaw.get(tok);
      return rec !== undefined && !rec.revoked && rec.kind === 'secret';
    }
    const sess = extractSessionToken(req);
    return sess !== undefined && activeSessions.has(sess);
  };

  const authenticatePublicKey = (
    req: http.IncomingMessage,
    url: URL,
    bodyObj?: Record<string, unknown>,
  ): StoredKeyRecord | undefined => {
    const headerKey = req.headers['x-ratata-api-key'];
    const authHeader = req.headers.authorization ?? '';
    const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const queryKey = url.searchParams.get('api_key') ?? undefined;
    const bodyKey = typeof bodyObj?.['api_key'] === 'string' ? bodyObj['api_key'] : undefined;
    const rawKey =
      (typeof headerKey === 'string' ? headerKey : undefined) ??
      bearerKey ??
      queryKey ??
      bodyKey;
    if (rawKey === undefined) return undefined;
    const rec = keysByRaw.get(rawKey);
    if (rec === undefined || rec.revoked || rec.kind !== 'public') {
      return undefined;
    }
    return rec;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const bodyBuf = await readRequestBody(req);
      let bodyJson: Record<string, unknown> | undefined;
      if (bodyBuf.length > 0) {
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8')) as unknown;
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            bodyJson = parsed as Record<string, unknown>;
          }
        } catch {
          // Non-JSON payload
        }
      }

      // 1. /healthz
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      // 2. /api/auth/*
      if (method === 'POST' && pathname === '/api/auth/login') {
        const email = typeof bodyJson?.['email'] === 'string' ? bodyJson['email'] : 'admin@ratata.test';
        const token = randomBytes(16).toString('hex');
        activeSessions.set(token, email);
        res.setHeader(
          'Set-Cookie',
          `ratata_session=${token}; HttpOnly; SameSite=Lax; Path=/`,
        );
        sendJson(res, 200, { email });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const tok = extractSessionToken(req);
        const email = tok !== undefined ? activeSessions.get(tok) : undefined;
        if (email === undefined) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        sendJson(res, 200, { email });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const tok = extractSessionToken(req);
        // Broken mode intentionally fails to revoke session token server-side
        if (mode === 'conforming' && tok !== undefined) {
          activeSessions.delete(tok);
        }
        res.setHeader('Set-Cookie', 'ratata_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
        sendJson(res, 200, { logged_out: true });
        return;
      }

      // 3. /api/admin/health
      if (method === 'GET' && pathname === '/api/admin/health') {
        if (mode === 'broken') {
          // Broken mode skips auth check completely!
          sendJson(res, 200, { status: 'leaked' });
          return;
        }
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        sendJson(res, 200, {
          memory: { rss_bytes: 28_000_000 },
          storage: { core_db_bytes: 65_536, events_db_bytes: 65_536, wal_bytes: 0 },
          ingest: { events_per_sec: 1, queue_depth: 0 },
          query_latency: { p50_ms: 1, p95_ms: 2, p99_ms: 3 },
          tigris: { put_count: 0, get_count: 0, storage_bytes: 0 },
          backup: { status: 'idle' },
          cost: { projected_monthly_usd: 3.28 },
        });
        return;
      }

      // 4. /api/admin/projects
      if (pathname === '/api/admin/projects') {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        if (method === 'GET') {
          sendJson(res, 200, { projects: [...projects.values()] });
          return;
        }
        if (method === 'POST') {
          const id = `proj_${++projSeq}`;
          const name = typeof bodyJson?.['name'] === 'string' ? bodyJson['name'] : id;
          const proj = { id, name };
          projects.set(id, proj);
          eventsByProject.set(id, []);
          dedupByProject.set(id, new Set());
          flagsByProject.set(id, new Map());
          sendJson(res, 201, proj);
          return;
        }
      }

      // 5. /api/admin/projects/:pid/keys (and /:kid)
      const keysMatch = /^\/api\/admin\/projects\/([^/]+)\/keys(?:\/([^/]+))?$/.exec(pathname);
      if (keysMatch !== null) {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const pid = decodeURIComponent(keysMatch[1] ?? '');
        const kid = keysMatch[2] !== undefined ? decodeURIComponent(keysMatch[2]) : undefined;

        if (method === 'GET' && kid === undefined) {
          const list = [...keysById.values()]
            .filter((k) => k.projectId === pid && !k.revoked)
            .map((k) => ({ id: k.id, kind: k.kind, prefix: k.prefix }));
          sendJson(res, 200, { keys: list });
          return;
        }
        if (method === 'POST' && kid === undefined) {
          const rawKind = String(bodyJson?.['kind'] ?? bodyJson?.['type'] ?? 'public');
          const kind: 'public' | 'secret' | 'mcp' =
            rawKind === 'secret' ? 'secret' : rawKind === 'mcp' ? 'mcp' : 'public';
          const prefixTag = kind === 'public' ? 'rat_pk_' : kind === 'secret' ? 'rat_sk_' : 'rat_mcp_';
          const raw = `${prefixTag}${randomBytes(16).toString('hex')}`;
          const id = `key_${++keySeq}`;
          const rec: StoredKeyRecord = {
            id,
            projectId: pid,
            kind,
            raw,
            prefix: raw.slice(0, 12),
            revoked: false,
          };
          keysByRaw.set(raw, rec);
          keysById.set(id, rec);
          sendJson(res, 201, { id, kind, prefix: rec.prefix, key: raw });
          return;
        }
        if (method === 'DELETE' && kid !== undefined) {
          const rec = keysById.get(kid);
          if (rec === undefined || rec.projectId !== pid) {
            sendJson(res, 404, { error: 'not_found' });
            return;
          }
          // Broken mode returns 204 without revoking the key!
          if (mode === 'conforming') {
            rec.revoked = true;
          }
          res.statusCode = 204;
          res.end();
          return;
        }
      }

      // 6. Public Ingestion: /api/v1/capture & /api/v1/batch
      if (method === 'POST' && (pathname === '/api/v1/capture' || pathname === '/api/v1/batch')) {
        const keyRec = authenticatePublicKey(req, url, bodyJson);
        if (keyRec === undefined) {
          sendJson(res, 401, { error: 'invalid_api_key' });
          return;
        }
        if (mode === 'broken') {
          sendJson(res, 200, { accepted: 0, deduplicated: 0, warnings: [] });
          return;
        }
        const batchRaw = Array.isArray(bodyJson?.['batch'])
          ? (bodyJson['batch'] as Record<string, unknown>[])
          : bodyJson !== undefined
            ? [bodyJson]
            : [];
        const projEvents = eventsByProject.get(keyRec.projectId) ?? [];
        const projDedup = dedupByProject.get(keyRec.projectId) ?? new Set<string>();
        let accepted = 0;
        let deduplicated = 0;
        for (const item of batchRaw) {
          const uuid = typeof item['uuid'] === 'string' ? item['uuid'] : randomBytes(16).toString('hex');
          if (projDedup.has(uuid)) {
            deduplicated += 1;
            continue;
          }
          projDedup.add(uuid);
          projEvents.push({
            uuid,
            event: String(item['event'] ?? ''),
            distinct_id: String(item['distinct_id'] ?? ''),
            timestamp:
              typeof item['timestamp'] === 'string' ? item['timestamp'] : new Date().toISOString(),
            seq: typeof item['seq'] === 'number' ? item['seq'] : undefined,
            properties:
              item['properties'] !== null &&
              typeof item['properties'] === 'object' &&
              !Array.isArray(item['properties'])
                ? (item['properties'] as Record<string, unknown>)
                : {},
          });
          accepted += 1;
        }
        sendJson(res, 202, { accepted, deduplicated, warnings: [] });
        return;
      }

      // 7. Public Flags Evaluate: /api/v1/flags/evaluate
      if (method === 'POST' && pathname === '/api/v1/flags/evaluate') {
        const keyRec = authenticatePublicKey(req, url, bodyJson);
        if (keyRec === undefined) {
          sendJson(res, 401, { error: 'invalid_api_key' });
          return;
        }
        if (mode === 'broken') {
          sendJson(res, 200, {
            flags: {},
            payloads: {},
            errors_while_computing_flags: false,
            request_id: 'broken',
          });
          return;
        }
        const projectFlags = flagsByProject.get(keyRec.projectId) ?? new Map<string, StoredFlagRecord>();
        const flagsOut: Record<string, unknown> = {};
        const payloadsOut: Record<string, unknown> = {};
        for (const [k, f] of projectFlags.entries()) {
          if (!f.active) {
            flagsOut[k] = false;
            continue;
          }
          flagsOut[k] = true;
          const payloads = f.filters['payloads'];
          if (
            payloads !== null &&
            typeof payloads === 'object' &&
            !Array.isArray(payloads) &&
            'true' in (payloads as Record<string, unknown>)
          ) {
            payloadsOut[k] = (payloads as Record<string, unknown>)['true'];
          }
        }
        sendJson(res, 200, {
          flags: flagsOut,
          payloads: payloadsOut,
          errors_while_computing_flags: false,
          request_id: randomBytes(8).toString('hex'),
        });
        return;
      }

      // 8. Admin Events Explorer: /api/admin/projects/:pid/events
      const eventsMatch = /^\/api\/admin\/projects\/([^/]+)\/events$/.exec(pathname);
      if (method === 'GET' && eventsMatch !== null) {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const pid = decodeURIComponent(eventsMatch[1] ?? '');
        const list = eventsByProject.get(pid) ?? [];
        sendJson(res, 200, { events: list, next_cursor: null });
        return;
      }

      // 9. Admin Flags CRUD: /api/admin/projects/:pid/flags (and /:flag_key)
      const flagsMatch = /^\/api\/admin\/projects\/([^/]+)\/flags(?:\/([^/]+))?$/.exec(pathname);
      if (flagsMatch !== null) {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const pid = decodeURIComponent(flagsMatch[1] ?? '');
        const flagKey =
          flagsMatch[2] !== undefined ? decodeURIComponent(flagsMatch[2]) : undefined;
        const projFlags = flagsByProject.get(pid) ?? new Map<string, StoredFlagRecord>();

        if (method === 'GET' && flagKey === undefined) {
          sendJson(res, 200, { flags: [...projFlags.values()] });
          return;
        }
        if (method === 'POST' && flagKey === undefined && bodyJson !== undefined) {
          const key = String(bodyJson['key'] ?? '');
          const rec: StoredFlagRecord = {
            key,
            name: String(bodyJson['name'] ?? key),
            active: Boolean(bodyJson['active'] ?? true),
            filters:
              bodyJson['filters'] !== null &&
              typeof bodyJson['filters'] === 'object' &&
              !Array.isArray(bodyJson['filters'])
                ? (bodyJson['filters'] as Record<string, unknown>)
                : {},
          };
          projFlags.set(key, rec);
          sendJson(res, 201, rec);
          return;
        }
        if (method === 'PATCH' && flagKey !== undefined && bodyJson !== undefined) {
          const existing = projFlags.get(flagKey);
          if (existing === undefined) {
            sendJson(res, 404, { error: 'not_found' });
            return;
          }
          if (typeof bodyJson['active'] === 'boolean') {
            existing.active = bodyJson['active'];
          }
          sendJson(res, 200, existing);
          return;
        }
        if (method === 'DELETE' && flagKey !== undefined) {
          projFlags.delete(flagKey);
          res.statusCode = 204;
          res.end();
          return;
        }
      }

      // 10. SQL Console Schema & Query: /api/admin/projects/:pid/sql/{schema,query}
      const sqlSchemaMatch = /^\/api\/admin\/projects\/([^/]+)\/sql\/schema$/.exec(pathname);
      if (method === 'GET' && sqlSchemaMatch !== null) {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const baseTables = [
          { name: 'persons', columns: ['id', 'is_identified', 'properties'] },
          { name: 'groups', columns: ['group_type', 'group_key', 'properties'] },
        ];
        if (mode === 'broken') {
          baseTables.push({ name: 'api_keys', columns: ['id', 'key_hash'] });
        }
        sendJson(res, 200, {
          tables: baseTables,
          views: [
            {
              name: 'events_v',
              columns: ['uuid', 'event_name', 'distinct_id', 'ts_ms', 'props_json'],
            },
          ],
        });
        return;
      }

      const sqlQueryMatch = /^\/api\/admin\/projects\/([^/]+)\/sql\/query$/.exec(pathname);
      if (method === 'POST' && sqlQueryMatch !== null) {
        if (!authenticateAdmin(req)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        if (mode === 'broken') {
          sendJson(res, 200, { columns: ['event_name', 'cnt'], rows: [], truncated: true, elapsed_ms: 1 });
          return;
        }
        const pid = decodeURIComponent(sqlQueryMatch[1] ?? '');
        const evs = eventsByProject.get(pid) ?? [];
        const counts = new Map<string, number>();
        for (const ev of evs) {
          if (ev.event === 'sql_purchase' || ev.event === 'sql_signup') {
            counts.set(ev.event, (counts.get(ev.event) ?? 0) + 1);
          }
        }
        const rows = [...counts.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, cnt]) => [name, cnt]);
        sendJson(res, 200, {
          columns: ['event_name', 'cnt'],
          rows,
          truncated: false,
          elapsed_ms: 2,
        });
        return;
      }

      sendJson(res, 404, { error: 'not_found', path: pathname });
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    setMode(next: MockMode) {
      mode = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Live Stateful HTTP Mock Proof (Conforming = 100% PASS, Broken = 100% FAIL)', () => {
  const REPRESENTATIVE_IDS = [
    'T1-FA01-01',
    'T1-FA05-01',
    'T1-FA10-01',
    'T1-FA10-02',
    'T1-FA12-01',
    'T1-FA12-02',
    'T1-FA12-03',
  ] as const;

  let mock: Awaited<ReturnType<typeof createTier1ContractMockServer>>;

  beforeAll(async () => {
    mock = await createTier1ContractMockServer();
  });

  afterAll(async () => {
    await mock.close();
  });

  it('passes 7/7 representative Tier 1 tests against a conforming server and fails 7/7 (E2EAssertionError) against a broken server', async () => {
    const selectedTests = REPRESENTATIVE_IDS.map((id) => {
      const found = tier1Tests.find((t) => t.id === id);
      expect(found, `Representative test ${id} must exist`).toBeDefined();
      return found as E2ETestCase;
    });

    // 1. Conforming server -> 7/7 PASS
    mock.setMode('conforming');
    const conformingSummary = await runSuite(
      selectedTests,
      {
        tier: 1,
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 10_000,
        timeoutExplicit: true,
        baseUrl: mock.baseUrl,
        json: true,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );

    expect(conformingSummary.selected).toBe(7);
    expect(conformingSummary.passed).toBe(7);
    expect(conformingSummary.failed).toBe(0);
    expect(conformingSummary.errored).toBe(0);

    // 2. Broken server -> 0/7 PASS, 7/7 FAIL (all genuine E2EAssertionError, 0 unhandled errors)
    mock.setMode('broken');
    const brokenSummary = await runSuite(
      selectedTests,
      {
        tier: 1,
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 10_000,
        timeoutExplicit: true,
        baseUrl: mock.baseUrl,
        json: true,
      },
      { stdoutWrite: () => undefined, stderrWrite: () => undefined },
    );

    expect(brokenSummary.selected).toBe(7);
    expect(brokenSummary.passed).toBe(0);
    expect(brokenSummary.failed).toBe(7);
    expect(brokenSummary.errored).toBe(0);
    for (const r of brokenSummary.results) {
      expect(r.status, `${r.id} must fail with E2EAssertionError on broken server`).toBe('fail');
    }

    // Confirm SQL_SECRET_TABLES constant integrity
    expect(SQL_SECRET_TABLES).toEqual([
      'api_keys',
      'admin_users',
      'admin_sessions',
      'warehouse_sources',
    ]);
  });
});
