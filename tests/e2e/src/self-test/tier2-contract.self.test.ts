import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main as runCliMain } from '../cli.js';
import { RtrpError, decodeRtrpFrame, inspectRtrpHeader } from '../harness/rtrp.js';
import { runSuite } from '../harness/runner.js';
import { getAllTests, validateRegistry } from '../registry.js';
import { tier1Tests } from '../tiers/tier1/index.js';
import { TIER2_TESTS_BY_AREA, tier2Tests } from '../tiers/tier2/index.js';
import {
  FEATURE_AREA_IDS,
  FEATURE_AREA_META,
  type E2ETestCase,
  type FeatureAreaId,
  type TestRequirements,
} from '../tiers/types.js';

const EXPECTED_TIER2_AREA_COUNTS: Readonly<Record<FeatureAreaId, number>> = {
  'FA-01': 5,
  'FA-02': 5,
  'FA-03': 5,
  'FA-04': 6,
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

const REPRESENTATIVE_TIER2_IDS = [
  'T2-FA01-01', // >4 MiB payload rejection (413)
  'T2-FA06-01', // Experiment SRM detection (chi-square p < 0.001)
  'T2-FA09-01', // RTRP v1 header/compressed zip-bomb rejection (413)
  'T2-FA10-01', // Datasette SQL DML/DDL write rejection + integrity
  'T2-FA10-03', // Datasette secret table blocking + zero credential leak
  'T2-FA12-01', // rat_pk_* blocked across ALL admin endpoints (Bearer & X-Ratata-Api-Key)
  'T2-FA12-03', // POST /api/auth/setup locked after first admin exists
] as const;

// =============================================================================
// Block A: Tier 2 Registry Structure, Coverage, Zero-Overlap & Anti-Stub Contract
// =============================================================================

describe('Tier 2 Registry Structure, Coverage, Zero-Overlap & Anti-Stub Contract', () => {
  it('registers exact 67 Tier 2 tests (>= 65 floor) passing validateRegistry with zero overlap against Tier 1', () => {
    const allTests = getAllTests();
    expect(() => validateRegistry(allTests)).not.toThrow();

    const tier2 = allTests.filter((t) => t.tier === 2);
    expect(tier2Tests.length).toBe(67);
    expect(tier2.length).toBe(67);
    expect(tier2.length).toBeGreaterThanOrEqual(65);
    expect(allTests.length).toBeGreaterThanOrEqual(tier1Tests.length + tier2Tests.length);

    const t1Ids = new Set(tier1Tests.map((t) => t.id));
    for (const t2 of tier2Tests) {
      expect(t1Ids.has(t2.id), `Tier 2 ID ${t2.id} must not collide with Tier 1`).toBe(false);
    }
  });

  it('meets >= 5 minimum per Feature Area across all 13 areas (FA-01..FA-13)', () => {
    const allTier2 = getAllTests().filter((t) => t.tier === 2);
    for (const fa of FEATURE_AREA_IDS) {
      const areaTests = allTier2.filter((t) => t.featureArea === fa);
      expect(areaTests.length, `${fa} must meet tier2Min`).toBeGreaterThanOrEqual(
        FEATURE_AREA_META[fa].tier2Min,
      );
      expect(areaTests.length, `${fa} count matches expected`).toBe(EXPECTED_TIER2_AREA_COUNTS[fa]);
      expect(TIER2_TESTS_BY_AREA[fa].length, `${fa} barrel count matches`).toBe(areaTests.length);
    }
  });

  it('enforces 100% unique IDs, strict T2-FA##-## regex, and Feature Area prefix alignment', () => {
    const seen = new Set<string>();
    const idPattern = /^T2-FA(0[1-9]|1[0-3])-\d{2}$/;

    for (const test of tier2Tests) {
      expect(seen.has(test.id), `Duplicate ID: ${test.id}`).toBe(false);
      seen.add(test.id);
      expect(test.id).toMatch(idPattern);
      expect(test.tier).toBe(2);

      const expectedPrefix = `T2-${test.featureArea.replace('-', '')}-`;
      expect(
        test.id.startsWith(expectedPrefix),
        `Test ${test.id} must start with ${expectedPrefix} for featureArea ${test.featureArea}`,
      ).toBe(true);
    }
    expect(seen.size).toBe(tier2Tests.length);
  });

  it('covers all 26 PROJECT.md Feature Inventory items (#1..#26) across Tier 2', () => {
    const covered = new Set<number>();
    for (const test of tier2Tests) {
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
    expect(missing, 'Missing PROJECT.md features across Tier 2').toEqual([]);
  });

  it('validates metadata completeness, feature overlap, and TestRequirements declarations', () => {
    const byId = new Map(tier2Tests.map((t) => [t.id, t]));

    for (const test of tier2Tests) {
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

    // Explicit infra flags checks
    for (const id of ['T2-FA07-01', 'T2-FA07-02', 'T2-FA07-03', 'T2-FA07-04']) {
      expect(byId.get(id)?.requirements.requiresPostgres, `${id} requiresPostgres`).toBe(true);
    }
    for (const id of ['T2-FA08-01', 'T2-FA08-02', 'T2-FA08-03', 'T2-FA08-04', 'T2-FA08-05']) {
      expect(byId.get(id)?.requirements.requiresSdkBuild, `${id} requiresSdkBuild`).toBe(true);
    }
    for (const id of ['T2-FA11-05', 'T2-FA13-01', 'T2-FA13-02', 'T2-FA13-03', 'T2-FA13-04']) {
      expect(byId.get(id)?.requirements.isolatedServer, `${id} isolatedServer`).toBe(true);
    }
    for (const id of ['T2-FA13-01', 'T2-FA13-02', 'T2-FA13-03']) {
      expect(byId.get(id)?.requirements.requiresS3Mock, `${id} requiresS3Mock`).toBe(true);
    }
    expect(byId.get('T2-FA13-05')?.requirements.requiresDocker).toBe(true);
    expect(byId.get('T2-FA13-05')?.requirements.requiresServer).toBe(false);
    expect(byId.get('T2-FA13-05')?.requirements.requiresS3Mock).toBeUndefined();

    // All 7 live-mock-proved tests must NOT require isolatedServer so runSuite({ baseUrl }) works
    for (const id of REPRESENTATIVE_TIER2_IDS) {
      expect(
        byId.get(id)?.requirements.isolatedServer,
        `${id} must omit isolatedServer for live HTTP mock verification`,
      ).not.toBe(true);
    }
  });

  it('enforces genuine non-stub AsyncFunction handlers with awaits and assertions on all 67 tests', () => {
    for (const test of tier2Tests) {
      expect(test.run.constructor.name, `${test.id} must be async`).toBe('AsyncFunction');
      const src = Function.prototype.toString.call(test.run);
      expect(src.length, `${test.id} body must be substantive`).toBeGreaterThanOrEqual(120);
      expect(src, `${test.id} must contain no stub markers`).not.toMatch(
        /\b(TODO|FIXME|STUB|NOT_IMPLEMENTED)\b/i,
      );
      expect(src, `${test.id} must await real operations`).toMatch(/\bawait\b/);
      expect(src, `${test.id} must execute real assertions`).toMatch(
        /\bassert(?:[A-Z]\w*)?\s*\)?\s*\(/,
      );
    }
  });
});

// =============================================================================
// Block B: Combined Tier 1 + Tier 2 CLI Integration & Fail-Loud Checks
// =============================================================================

describe('CLI Integration (--list --tier 2, --tier all, --filter & fail-loud missing binary)', () => {
  it('returns exit 0 with total=67 and byTier["2"]=67 for --list --tier 2 --json', async () => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCliMain(['--list', '--tier', '2', '--json'], {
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
    expect(parsed.total).toBe(67);
    expect(parsed.byTier['2']).toBe(67);
    expect(parsed.byTier['1']).toBe(0);
    expect(parsed.tests.length).toBe(67);

    for (const fa of FEATURE_AREA_IDS) {
      const count = parsed.tests.filter((t) => t.featureArea === fa).length;
      expect(count, `CLI list ${fa}`).toBeGreaterThanOrEqual(5);
    }
  });

  it('includes all 68 Tier 1 and 67 Tier 2 tests in --list --tier all --json', async () => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCliMain(['--list', '--tier', 'all', '--json'], {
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
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
    };
    expect(parsed.total).toBe(parsed.totalRegistered);
    expect(parsed.total).toBeGreaterThanOrEqual(135);
    expect(parsed.byTier['1']).toBe(68);
    expect(parsed.byTier['2']).toBe(67);
  });

  it('filters Tier 2 tests accurately with --filter FA10', async () => {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCliMain(['--list', '--tier', '2', '--filter', 'FA10', '--json'], {
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: (chunk) => {
        stderr += chunk;
      },
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const parsed = JSON.parse(stdout) as { total: number; tests: Array<{ id: string }> };
    expect(parsed.total).toBe(5);
    for (const t of parsed.tests) {
      expect(t.id).toMatch(/^T2-FA10-\d{2}$/);
    }
  });

  it('fails loudly with exit code 1 when running a live Tier 2 test with a nonexistent binary', async () => {
    let stdout = '';
    const exitCode = await runCliMain(
      ['--tier', '2', '--filter', 'T2-FA10-01', '--binary', '/nonexistent/ratata-server', '--json'],
      {
        stdoutWrite: (chunk) => {
          stdout += chunk;
        },
        stderrWrite: () => undefined,
      },
    );

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout) as { selected: number; passed: number; errored: number };
    expect(parsed.selected).toBe(1);
    expect(parsed.passed).toBe(0);
    expect(parsed.errored).toBe(1);
  });
});

// =============================================================================
// Block C: Live Stateful In-Process HTTP Mock Proof (Conforming = 7/7 PASS, Broken = 7/7 FAIL)
// =============================================================================

type MockMode = 'conforming' | 'broken';

interface StoredKeyRecord {
  readonly id: string;
  readonly projectId: string;
  readonly kind: 'public' | 'secret' | 'mcp';
  readonly raw: string;
  readonly keyHash: string;
  readonly prefix: string;
  revoked: boolean;
}

interface StoredFlagRecord {
  readonly key: string;
  readonly name: string;
  readonly active: boolean;
  readonly filters: Record<string, unknown>;
}

interface StoredExperimentRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly flagKey: string;
  readonly goalEvent: string;
}

interface StoredEventRecord {
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly seq?: number;
  readonly properties: Record<string, unknown>;
}

const FOUR_MIB_BYTES = 4 * 1024 * 1024;

function erfcApprox(x: number): number {
  const absX = Math.abs(x);
  const t = 1 / (1 + 0.5 * absX);
  const poly =
    t *
    Math.exp(
      -absX * absX -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? poly : 2 - poly;
}

function chiSquare1DfPValue(chi2: number): number {
  if (!Number.isFinite(chi2) || chi2 <= 0) return 1.0;
  return Math.max(0, Math.min(1, erfcApprox(Math.sqrt(chi2 / 2))));
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', String(body.length));
  res.end(body);
}

async function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function decodeContentEncoding(raw: Buffer, contentEncodingHeader: string | undefined): Buffer {
  const enc = (contentEncodingHeader ?? '').toLowerCase();
  if (enc === 'gzip') return Buffer.from(zlib.gunzipSync(raw));
  if (enc === 'zstd') return Buffer.from(zlib.zstdDecompressSync(raw));
  return raw;
}

async function createTier2ContractMockServer(): Promise<{
  readonly baseUrl: string;
  setMode(mode: MockMode): void;
  close(): Promise<void>;
}> {
  let mode: MockMode = 'conforming';
  let projSeq = 0;
  let keySeq = 0;
  let expSeq = 0;

  const adminUsers = new Map<string, string>([['admin@ratata.test', 'RatataE2E!Pass123']]);
  const activeSessions = new Map<string, string>();
  const projects = new Map<string, { readonly id: string; readonly name: string }>();
  const keysByRaw = new Map<string, StoredKeyRecord>();
  const keysById = new Map<string, StoredKeyRecord>();
  const eventsByProject = new Map<string, StoredEventRecord[]>();
  const dedupByProject = new Map<string, Set<string>>();
  const flagsByProject = new Map<string, Map<string, StoredFlagRecord>>();
  const experimentsByProject = new Map<string, Map<string, StoredExperimentRecord>>();
  const replaysByProject = new Map<string, string[]>();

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

  const authenticateAdmin = (req: http.IncomingMessage): 'ok' | 'forbidden_pk' | 'unauthorized' => {
    const auth = req.headers.authorization ?? '';
    const xApiKey =
      typeof req.headers['x-ratata-api-key'] === 'string' ? req.headers['x-ratata-api-key'] : undefined;

    if (xApiKey !== undefined) {
      const rec = keysByRaw.get(xApiKey);
      if (rec !== undefined && !rec.revoked && rec.kind === 'public') {
        return mode === 'broken' ? 'ok' : 'forbidden_pk';
      }
    }

    if (auth.startsWith('Bearer ')) {
      const tok = auth.slice('Bearer '.length).trim();
      const rec = keysByRaw.get(tok);
      if (rec !== undefined && !rec.revoked) {
        if (rec.kind === 'secret') return 'ok';
        if (rec.kind === 'public') return mode === 'broken' ? 'ok' : 'forbidden_pk';
      }
      return 'unauthorized';
    }

    const sess = extractSessionToken(req);
    if (sess !== undefined && activeSessions.has(sess)) {
      return 'ok';
    }
    return 'unauthorized';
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
      const rawBuf = await readRawBody(req);

      // 1. /healthz
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      // 2. Public Replay Ingest: /api/v1/replay/ingest (binary body, do NOT parse as JSON)
      if (method === 'POST' && pathname === '/api/v1/replay/ingest') {
        const keyRec = authenticatePublicKey(req, url);
        if (keyRec === undefined) {
          sendJson(res, 401, { error: 'invalid_api_key' });
          return;
        }
        if (mode === 'broken') {
          sendJson(res, 202, { session_id: 'broken-session', chunk_seq: 0, deduplicated: false });
          return;
        }
        try {
          const insp = inspectRtrpHeader(rawBuf);
          decodeRtrpFrame(rawBuf, { strictPrivacyInvariant: true });
          const list = replaysByProject.get(keyRec.projectId) ?? [];
          if (!list.includes(insp.header.sessionId)) {
            list.push(insp.header.sessionId);
            replaysByProject.set(keyRec.projectId, list);
          }
          sendJson(res, 202, {
            session_id: insp.header.sessionId,
            chunk_seq: insp.header.chunkSeq,
            deduplicated: false,
          });
        } catch (err) {
          if (err instanceof RtrpError) {
            const isCapError =
              err.code === 'UNCOMPRESSED_LEN_EXCEEDS_CAP' ||
              err.code === 'COMPRESSED_LEN_EXCEEDS_CAP' ||
              err.code === 'ZIP_BOMB_DETECTED';
            sendJson(res, isCapError ? 413 : 400, { error: err.code, message: err.message });
            return;
          }
          sendJson(res, 400, { error: 'invalid_rtrp' });
        }
        return;
      }

      // 3. Public Event Ingest: /api/v1/capture & /api/v1/batch (>4 MiB check BEFORE JSON parse)
      if (method === 'POST' && (pathname === '/api/v1/capture' || pathname === '/api/v1/batch')) {
        if (rawBuf.length > FOUR_MIB_BYTES) {
          if (mode === 'conforming') {
            sendJson(res, 413, { error: 'payload_too_large' });
            return;
          }
          // Broken mode accepts > 4 MiB body with 202!
          sendJson(res, 202, { accepted: 1, deduplicated: 0, warnings: [] });
          return;
        }

        let decodedBuf: Buffer;
        try {
          decodedBuf = decodeContentEncoding(rawBuf, req.headers['content-encoding']);
        } catch {
          sendJson(res, 400, { error: 'invalid_encoding' });
          return;
        }

        if (decodedBuf.length > FOUR_MIB_BYTES) {
          sendJson(res, mode === 'conforming' ? 413 : 202, {
            accepted: mode === 'conforming' ? 0 : 1,
            deduplicated: 0,
            warnings: [],
          });
          return;
        }

        let bodyJson: Record<string, unknown> | undefined;
        try {
          const parsed = JSON.parse(decodedBuf.toString('utf8')) as unknown;
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            bodyJson = parsed as Record<string, unknown>;
          }
        } catch {
          sendJson(res, 400, { error: 'invalid_json' });
          return;
        }

        const keyRec = authenticatePublicKey(req, url, bodyJson);
        if (keyRec === undefined) {
          sendJson(res, 401, { error: 'invalid_api_key' });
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
          const uuid =
            typeof item['uuid'] === 'string' ? item['uuid'] : randomBytes(16).toString('hex');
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

      // Decode JSON for remaining auth/admin endpoints
      let bodyJson: Record<string, unknown> | undefined;
      if (rawBuf.length > 0) {
        try {
          const parsed = JSON.parse(rawBuf.toString('utf8')) as unknown;
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            bodyJson = parsed as Record<string, unknown>;
          }
        } catch {
          // Non-JSON payload
        }
      }

      // 4. Auth routes (/api/auth/setup, /api/auth/login)
      if (method === 'POST' && pathname === '/api/auth/setup') {
        if (mode === 'conforming' && adminUsers.size > 0) {
          sendJson(res, 403, { error: 'setup_locked' });
          return;
        }
        const email = typeof bodyJson?.['email'] === 'string' ? bodyJson['email'] : 'rogue@evil.test';
        const password = typeof bodyJson?.['password'] === 'string' ? bodyJson['password'] : 'pw';
        adminUsers.set(email, password);
        const token = randomBytes(16).toString('hex');
        activeSessions.set(token, email);
        res.setHeader('Set-Cookie', `ratata_session=${token}; HttpOnly; SameSite=Lax; Path=/`);
        sendJson(res, 201, { email });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const email = typeof bodyJson?.['email'] === 'string' ? bodyJson['email'] : '';
        const password = typeof bodyJson?.['password'] === 'string' ? bodyJson['password'] : '';
        const expectedPw = adminUsers.get(email);
        if (expectedPw === undefined || expectedPw !== password) {
          sendJson(res, 401, { error: 'invalid_credentials' });
          return;
        }
        const token = randomBytes(16).toString('hex');
        activeSessions.set(token, email);
        res.setHeader('Set-Cookie', `ratata_session=${token}; HttpOnly; SameSite=Lax; Path=/`);
        sendJson(res, 200, { email });
        return;
      }

      // 5. All /api/admin/* routes protected by strict Admin auth middleware
      if (pathname.startsWith('/api/admin/')) {
        const authStatus = authenticateAdmin(req);
        if (authStatus === 'forbidden_pk') {
          sendJson(res, 403, { error: 'public_key_forbidden_on_admin' });
          return;
        }
        if (authStatus === 'unauthorized') {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }

        // Projects
        if (pathname === '/api/admin/projects') {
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
            experimentsByProject.set(id, new Map());
            replaysByProject.set(id, []);
            sendJson(res, 201, proj);
            return;
          }
        }

        // Keys
        const keysMatch = /^\/api\/admin\/projects\/([^/]+)\/keys$/.exec(pathname);
        if (keysMatch !== null && method === 'POST') {
          const pid = decodeURIComponent(keysMatch[1] ?? '');
          const rawKind = String(bodyJson?.['kind'] ?? bodyJson?.['type'] ?? 'public');
          const kind: 'public' | 'secret' | 'mcp' =
            rawKind === 'secret' ? 'secret' : rawKind === 'mcp' ? 'mcp' : 'public';
          const prefixTag =
            kind === 'public' ? 'rat_pk_' : kind === 'secret' ? 'rat_sk_' : 'rat_mcp_';
          const raw = `${prefixTag}${randomBytes(16).toString('hex')}`;
          const id = `key_${++keySeq}`;
          const rec: StoredKeyRecord = {
            id,
            projectId: pid,
            kind,
            raw,
            keyHash: createHash('sha256').update(raw, 'utf8').digest('hex'),
            prefix: raw.slice(0, 12),
            revoked: false,
          };
          keysByRaw.set(raw, rec);
          keysById.set(id, rec);
          sendJson(res, 201, { id, kind, prefix: rec.prefix, key: raw });
          return;
        }

        // Events (newest-first so waitForEventUuids finds trailing event immediately)
        const eventsMatch = /^\/api\/admin\/projects\/([^/]+)\/events$/.exec(pathname);
        if (eventsMatch !== null && method === 'GET') {
          const pid = decodeURIComponent(eventsMatch[1] ?? '');
          const list = [...(eventsByProject.get(pid) ?? [])].reverse();
          const limit = Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '100', 10));
          const offset = Math.max(0, Number.parseInt(url.searchParams.get('cursor') ?? '0', 10));
          const slice = list.slice(offset, offset + limit);
          const nextCursor = offset + limit < list.length ? String(offset + limit) : null;
          sendJson(res, 200, { events: slice, next_cursor: nextCursor });
          return;
        }

        // Flags
        const flagsMatch = /^\/api\/admin\/projects\/([^/]+)\/flags$/.exec(pathname);
        if (flagsMatch !== null) {
          const pid = decodeURIComponent(flagsMatch[1] ?? '');
          const projFlags = flagsByProject.get(pid) ?? new Map<string, StoredFlagRecord>();
          if (method === 'GET') {
            sendJson(res, 200, { flags: [...projFlags.values()] });
            return;
          }
          if (method === 'POST' && bodyJson !== undefined) {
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
        }

        // Experiments
        const expCreateMatch = /^\/api\/admin\/projects\/([^/]+)\/experiments$/.exec(pathname);
        if (expCreateMatch !== null && method === 'POST' && bodyJson !== undefined) {
          const pid = decodeURIComponent(expCreateMatch[1] ?? '');
          const projExps = experimentsByProject.get(pid) ?? new Map<string, StoredExperimentRecord>();
          const id = `exp_${++expSeq}`;
          const rec: StoredExperimentRecord = {
            id,
            projectId: pid,
            name: String(bodyJson['name'] ?? id),
            flagKey: String(bodyJson['feature_flag_key'] ?? ''),
            goalEvent: String(bodyJson['goal_event'] ?? ''),
          };
          projExps.set(id, rec);
          sendJson(res, 201, rec);
          return;
        }

        // Experiment Results (with exact Pearson chi-square SRM computation)
        const expResMatch =
          /^\/api\/admin\/projects\/([^/]+)\/experiments\/([^/]+)\/results$/.exec(pathname);
        if (expResMatch !== null && method === 'GET') {
          const pid = decodeURIComponent(expResMatch[1] ?? '');
          const eid = decodeURIComponent(expResMatch[2] ?? '');
          const exp = experimentsByProject.get(pid)?.get(eid);
          if (exp === undefined) {
            sendJson(res, 404, { error: 'experiment_not_found' });
            return;
          }
          const flag = flagsByProject.get(pid)?.get(exp.flagKey);
          const mv = flag?.filters['multivariate'] as
            | { variants?: Array<{ key: string; rollout_percentage: number }> }
            | undefined;
          const variantSpecs = mv?.variants ?? [
            { key: 'control', rollout_percentage: 50 },
            { key: 'treatment', rollout_percentage: 50 },
          ];

          const evs = eventsByProject.get(pid) ?? [];
          const assignedByUser = new Map<string, string>();
          for (const ev of evs) {
            if (
              ev.event === '$feature_flag_called' &&
              ev.properties['$feature_flag'] === exp.flagKey
            ) {
              const resp = String(ev.properties['$feature_flag_response'] ?? '');
              if (!assignedByUser.has(ev.distinct_id) && resp !== '') {
                assignedByUser.set(ev.distinct_id, resp);
              }
            }
          }
          const convertedUsers = new Set<string>();
          for (const ev of evs) {
            if (ev.event === exp.goalEvent && assignedByUser.has(ev.distinct_id)) {
              convertedUsers.add(ev.distinct_id);
            }
          }

          const counts = new Map<string, { exposures: number; conversions: number }>();
          for (const v of variantSpecs) {
            counts.set(v.key, { exposures: 0, conversions: 0 });
          }
          for (const [uid, variantKey] of assignedByUser.entries()) {
            const bucket = counts.get(variantKey);
            if (bucket !== undefined) {
              bucket.exposures += 1;
              if (convertedUsers.has(uid)) {
                bucket.conversions += 1;
              }
            }
          }

          const totalN = [...counts.values()].reduce((s, c) => s + c.exposures, 0);
          const totalWeight = variantSpecs.reduce((s, v) => s + v.rollout_percentage, 0);
          let chi2 = 0;
          if (totalN > 0 && totalWeight > 0) {
            for (const v of variantSpecs) {
              const obs = counts.get(v.key)?.exposures ?? 0;
              const expected = totalN * (v.rollout_percentage / totalWeight);
              if (expected > 0) {
                chi2 += ((obs - expected) * (obs - expected)) / expected;
              }
            }
          }
          const srmP = chiSquare1DfPValue(chi2);
          const srmDetected = mode === 'conforming' ? srmP < 0.001 : false;
          const reportedSrmP = mode === 'conforming' ? srmP : 0.99;

          const variants = variantSpecs.map((v) => {
            const c = counts.get(v.key) ?? { exposures: 0, conversions: 0 };
            return {
              key: v.key,
              exposures: c.exposures,
              conversions: c.conversions,
              conversion_rate: c.exposures > 0 ? c.conversions / c.exposures : 0,
            };
          });

          sendJson(res, 200, {
            variants,
            srm: { detected: srmDetected, p_value: reportedSrmP },
            srm_detected: srmDetected,
            srm_p_value: reportedSrmP,
          });
          return;
        }

        // Replays List
        const replaysMatch = /^\/api\/admin\/projects\/([^/]+)\/replays$/.exec(pathname);
        if (replaysMatch !== null && method === 'GET') {
          const pid = decodeURIComponent(replaysMatch[1] ?? '');
          const sids = replaysByProject.get(pid) ?? [];
          sendJson(res, 200, { replays: sids.map((session_id) => ({ session_id })) });
          return;
        }

        // SQL Console Query (Datasette-hardened in conforming mode; leaky/writable in broken mode)
        const sqlQueryMatch = /^\/api\/admin\/projects\/([^/]+)\/sql\/query$/.exec(pathname);
        if (sqlQueryMatch !== null && method === 'POST') {
          const pid = decodeURIComponent(sqlQueryMatch[1] ?? '');
          const rawSql = typeof bodyJson?.['sql'] === 'string' ? bodyJson['sql'] : '';
          const cleaned = stripSqlComments(rawSql).trim();

          const isWriteStmt =
            /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|VACUUM|REINDEX|REPLACE|ATTACH|DETACH|PRAGMA)\b/i.test(
              cleaned,
            );
          const normalizedIdentifiers = cleaned.replace(/["`[\]]/g, '');
          const referencesSecretTable =
            /\b(?:main\.)?(api_keys|admin_users|admin_sessions|warehouse_sources)\b/i.test(
              normalizedIdentifiers,
            );

          if (isWriteStmt) {
            if (mode === 'conforming') {
              sendJson(res, 403, { error: 'readonly_sql_write_blocked' });
              return;
            }
            // Broken mode executes/accepts writes!
            if (/\bDELETE\b/i.test(cleaned)) {
              eventsByProject.set(pid, []);
            }
            sendJson(res, 200, { columns: [], rows: [], truncated: false, elapsed_ms: 1 });
            return;
          }

          if (referencesSecretTable) {
            if (mode === 'conforming') {
              sendJson(res, 403, { error: 'forbidden_table' });
              return;
            }
            // Broken mode leaks api_keys SHA-256 hashes!
            const leakedRows = [...keysById.values()].map((k) => [k.id, k.keyHash]);
            sendJson(res, 200, {
              columns: ['id', 'key_hash'],
              rows: leakedRows,
              truncated: false,
              elapsed_ms: 1,
            });
            return;
          }

          // Safe COUNT(*) query on events_v
          const countMatch = /event_name\s*=\s*'([^']+)'/i.exec(cleaned);
          if (countMatch !== null) {
            const evName = countMatch[1] ?? '';
            const evs = eventsByProject.get(pid) ?? [];
            const cnt = evs.filter((e) => e.event === evName).length;
            sendJson(res, 200, {
              columns: ['cnt'],
              rows: [[cnt]],
              truncated: false,
              elapsed_ms: 1,
            });
            return;
          }

          // Safe SELECT 1 AS <alias>
          const aliasMatch = /SELECT\s+1\s+AS\s+([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(cleaned);
          if (aliasMatch !== null) {
            sendJson(res, 200, {
              columns: [aliasMatch[1] ?? 'ok'],
              rows: [[1]],
              truncated: false,
              elapsed_ms: 1,
            });
            return;
          }

          sendJson(res, 200, { columns: ['ok'], rows: [[1]], truncated: false, elapsed_ms: 1 });
          return;
        }

        // Catch-all for remaining admin endpoints probed by T2-FA12-01 in broken mode
        sendJson(res, 200, { ok: true });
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

describe('Tier 2 Live Stateful HTTP Mock Proof (Conforming = 7/7 PASS, Broken = 7/7 FAIL)', () => {
  let mock: Awaited<ReturnType<typeof createTier2ContractMockServer>>;

  beforeAll(async () => {
    mock = await createTier2ContractMockServer();
  });

  afterAll(async () => {
    await mock.close();
  });

  it('passes 7/7 representative Tier 2 tests against conforming mock and fails 7/7 via E2EAssertionError against broken mock', async () => {
    const selectedTests = REPRESENTATIVE_TIER2_IDS.map((id) => {
      const found = tier2Tests.find((t) => t.id === id);
      expect(found, `Representative Tier 2 test ${id} must exist`).toBeDefined();
      return found as E2ETestCase;
    });

    // 1. Conforming server -> 7/7 PASS
    mock.setMode('conforming');
    const conformingSummary = await runSuite(
      selectedTests,
      {
        tier: 2,
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 15_000,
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
        tier: 2,
        filterRegex: null,
        filterRaw: null,
        failFast: false,
        timeoutMs: 15_000,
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
      expect(r.status, `${r.id} must fail via E2EAssertionError on broken server`).toBe('fail');
    }
  });
});
