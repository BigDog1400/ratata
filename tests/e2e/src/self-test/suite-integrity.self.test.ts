import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  flushStream,
  installBrokenPipeGuard,
  main as runCliMain,
} from '../cli.js';
import { runSuite } from '../harness/runner.js';
import { getE2ERoot } from '../harness/server.js';
import { getAllTests, validateRegistry } from '../registry.js';
import { tier1Tests } from '../tiers/tier1/index.js';
import { tier2Tests } from '../tiers/tier2/index.js';
import { tier3Tests } from '../tiers/tier3/index.js';
import { tier4Tests } from '../tiers/tier4/index.js';
import {
  FEATURE_AREA_IDS,
  FEATURE_AREA_META,
  type E2ETestCase,
  type FeatureAreaId,
  type TestRequirements,
} from '../tiers/types.js';

const execFileAsync = promisify(execFile);

const VALID_REQ_KEYS = new Set<keyof TestRequirements>([
  'requiresServer',
  'requiresDocker',
  'requiresPostgres',
  'requiresS3Mock',
  'requiresSdkBuild',
  'requiresDashboardDist',
  'isolatedServer',
]);

const EXPECTED_T3_IDS = Array.from(
  { length: 16 },
  (_, i) => `T3-${String(i + 1).padStart(2, '0')}`,
);
const EXPECTED_T4_IDS = ['T4-01', 'T4-02', 'T4-03', 'T4-04', 'T4-05', 'T4-06', 'T4-07'] as const;
const LIVE_MOCK_TEST_IDS = ['T3-01', 'T3-02', 'T3-05', 'T3-14', 'T4-01'] as const;

function findMissingProjectFeatures(tests: readonly E2ETestCase[]): number[] {
  const covered = new Set<number>();
  for (const test of tests) {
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
  return missing;
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

// =============================================================================
// Block A: Grand 4-Tier Thresholds, Global Uniqueness & 100% Feature/Area Coverage
// =============================================================================

describe('Block A: Grand 4-Tier Thresholds, Global Uniqueness & 100% Feature/Area Coverage', () => {
  it('meets all grand 4-tier coverage thresholds (158 total = 68 T1 + 67 T2 + 16 T3 + 7 T4)', () => {
    const allTests = getAllTests();
    expect(() => validateRegistry(allTests)).not.toThrow();

    expect(tier1Tests.length).toBe(68);
    expect(tier1Tests.length).toBeGreaterThanOrEqual(65);
    expect(tier2Tests.length).toBe(67);
    expect(tier2Tests.length).toBeGreaterThanOrEqual(65);
    expect(tier3Tests.length).toBe(16);
    expect(tier3Tests.length).toBeGreaterThanOrEqual(13);
    expect(tier4Tests.length).toBe(7);
    expect(tier4Tests.length).toBeGreaterThanOrEqual(7);

    expect(allTests.length).toBe(158);
    expect(allTests.length).toBeGreaterThanOrEqual(150);

    expect(allTests.filter((t) => t.tier === 1).length).toBe(tier1Tests.length);
    expect(allTests.filter((t) => t.tier === 2).length).toBe(tier2Tests.length);
    expect(allTests.filter((t) => t.tier === 3).length).toBe(tier3Tests.length);
    expect(allTests.filter((t) => t.tier === 4).length).toBe(tier4Tests.length);
  });

  it('satisfies per-FA minimums across all 13 areas, Tier 3 pairwise participation, and Tier 4 infra flags', () => {
    const allTests = getAllTests();
    const pairCountsByFa = new Map<FeatureAreaId, Set<FeatureAreaId>>();
    for (const fa of FEATURE_AREA_IDS) {
      pairCountsByFa.set(fa, new Set<FeatureAreaId>());
    }

    for (const t3 of tier3Tests) {
      expect(t3.featureAreas, `${t3.id} must declare featureAreas`).toBeDefined();
      const areas = t3.featureAreas ?? [];
      expect(areas.length, `${t3.id} must span >= 2 feature areas`).toBeGreaterThanOrEqual(2);
      expect(areas[0], `${t3.id} featureAreas[0] must equal primary featureArea`).toBe(
        t3.featureArea,
      );
      expect(new Set(areas).size, `${t3.id} featureAreas must contain no duplicates`).toBe(
        areas.length,
      );
      for (const a of areas) {
        for (const b of areas) {
          if (a !== b) {
            pairCountsByFa.get(a)?.add(b);
          }
        }
      }
    }

    for (const fa of FEATURE_AREA_IDS) {
      const t1Count = allTests.filter((t) => t.tier === 1 && t.featureArea === fa).length;
      const t2Count = allTests.filter((t) => t.tier === 2 && t.featureArea === fa).length;
      const t3Participating = tier3Tests.filter(
        (t) => t.featureArea === fa || (t.featureAreas ?? []).includes(fa),
      ).length;
      const distinctPartners = pairCountsByFa.get(fa)?.size ?? 0;

      expect(t1Count, `${fa} Tier 1 min`).toBeGreaterThanOrEqual(FEATURE_AREA_META[fa].tier1Min);
      expect(t2Count, `${fa} Tier 2 min`).toBeGreaterThanOrEqual(FEATURE_AREA_META[fa].tier2Min);
      expect(t3Participating, `${fa} Tier 3 participation >= 1`).toBeGreaterThanOrEqual(1);
      expect(distinctPartners, `${fa} Tier 3 distinct partner FAs >= 2`).toBeGreaterThanOrEqual(2);
    }

    // Tier 4 multi-FA integrity & canonical infrastructure requirements
    const t4ById = new Map(tier4Tests.map((t) => [t.id, t]));
    expect([...t4ById.keys()].sort()).toEqual([...EXPECTED_T4_IDS]);

    const t4CoveredFAs = new Set<FeatureAreaId>();
    for (const t4 of tier4Tests) {
      const areas = t4.featureAreas ?? [];
      expect(areas.length, `${t4.id} must span >= 3 feature areas`).toBeGreaterThanOrEqual(3);
      expect(areas[0], `${t4.id} featureAreas[0] must equal primary featureArea`).toBe(
        t4.featureArea,
      );
      expect(new Set(areas).size, `${t4.id} featureAreas must have no duplicates`).toBe(
        areas.length,
      );
      for (const a of areas) {
        t4CoveredFAs.add(a);
      }
    }
    expect(t4CoveredFAs.size, 'Tier 4 must span all 13 Feature Areas').toBe(13);

    expect(t4ById.get('T4-01')?.requirements.requiresServer).toBe(true);
    expect(t4ById.get('T4-01')?.requirements.isolatedServer).not.toBe(true);
    expect(t4ById.get('T4-02')?.requirements.requiresServer).toBe(true);
    expect(t4ById.get('T4-03')?.requirements.requiresPostgres).toBe(true);
    expect(t4ById.get('T4-04')?.requirements.requiresPostgres).toBe(true);
    expect(t4ById.get('T4-04')?.requirements.requiresS3Mock).toBe(true);
    expect(t4ById.get('T4-04')?.requirements.isolatedServer).toBe(true);
    expect(t4ById.get('T4-05')?.requirements.requiresS3Mock).toBe(true);
    expect(t4ById.get('T4-05')?.requirements.isolatedServer).toBe(true);
    expect(t4ById.get('T4-06')?.requirements.requiresSdkBuild).toBe(true);
    expect(t4ById.get('T4-07')?.requirements.requiresDocker).toBe(true);
    expect(t4ById.get('T4-07')?.requirements.requiresDashboardDist).toBe(true);
    expect(t4ById.get('T4-07')?.requirements.requiresServer).toBe(false);
  });

  it('enforces 100% global ID uniqueness and strict per-tier ID naming conventions across all 158 tests', () => {
    const allTests = getAllTests();
    const seen = new Set<string>();

    const t1Re = /^T1-FA(0[1-9]|1[0-3])-\d{2}$/;
    const t2Re = /^T2-FA(0[1-9]|1[0-3])-\d{2}$/;
    const t3Re = /^T3-(0[1-9]|1[0-6])$/;
    const t4Re = /^T4-0[1-7]$/;

    for (const test of allTests) {
      expect(seen.has(test.id), `Duplicate ID: ${test.id}`).toBe(false);
      seen.add(test.id);

      if (test.tier === 1) {
        expect(test.id).toMatch(t1Re);
        expect(test.id.startsWith(`T1-${test.featureArea.replace('-', '')}-`)).toBe(true);
      } else if (test.tier === 2) {
        expect(test.id).toMatch(t2Re);
        expect(test.id.startsWith(`T2-${test.featureArea.replace('-', '')}-`)).toBe(true);
      } else if (test.tier === 3) {
        expect(test.id).toMatch(t3Re);
      } else {
        expect(test.id).toMatch(t4Re);
      }
    }

    expect(seen.size).toBe(158);
    expect(tier3Tests.map((t) => t.id).sort()).toEqual([...EXPECTED_T3_IDS]);
    expect(tier4Tests.map((t) => t.id).sort()).toEqual([...EXPECTED_T4_IDS]);
  });

  it('covers all 26 PROJECT.md Feature Inventory items (#1..#26) in Tier 1, Tier 2, Tier 4, and overall', () => {
    const allTests = getAllTests();
    expect(findMissingProjectFeatures(tier1Tests)).toEqual([]);
    expect(findMissingProjectFeatures(tier2Tests)).toEqual([]);
    expect(findMissingProjectFeatures(tier4Tests)).toEqual([]);
    expect(findMissingProjectFeatures(allTests)).toEqual([]);

    for (const test of allTests) {
      const uniqueFeats = new Set(test.projectFeatures);
      expect(uniqueFeats.size, `${test.id} projectFeatures has no duplicates`).toBe(
        test.projectFeatures.length,
      );
      for (const f of test.projectFeatures) {
        expect(Number.isInteger(f) && f >= 1 && f <= 26, `${test.id} feature ${f} in 1..26`).toBe(
          true,
        );
      }

      const areaUnionFeatures = new Set<number>();
      for (const fa of [test.featureArea, ...(test.featureAreas ?? [])]) {
        for (const f of FEATURE_AREA_META[fa].projectFeatures) {
          areaUnionFeatures.add(f);
        }
      }
      const overlaps = test.projectFeatures.some((f) => areaUnionFeatures.has(f));
      expect(overlaps, `${test.id} projectFeatures overlaps declared feature area(s)`).toBe(true);
    }
  });
});

// =============================================================================
// Block B: Anti-Stub Runtime & Static Opaque-Box Audit (All 158 Tests)
// =============================================================================

describe('Block B: Anti-Stub Runtime & Static Opaque-Box Audit (All 158 Tests)', () => {
  it('enforces complete metadata, valid TestRequirements, and genuine AsyncFunction bodies across all 158 tests', () => {
    const allTests = getAllTests();

    for (const test of allTests) {
      expect(test.name.trim().length, `${test.id} name length`).toBeGreaterThanOrEqual(8);
      expect(test.description.trim().length, `${test.id} description length`).toBeGreaterThanOrEqual(
        15,
      );

      for (const [k, v] of Object.entries(test.requirements)) {
        expect(VALID_REQ_KEYS.has(k as keyof TestRequirements), `${test.id} valid req ${k}`).toBe(
          true,
        );
        if (v !== undefined) {
          expect(typeof v, `${test.id} req ${k} boolean`).toBe('boolean');
        }
      }

      expect(test.run.constructor.name, `${test.id} AsyncFunction`).toBe('AsyncFunction');
      const src = Function.prototype.toString.call(test.run);
      const minLen = test.tier === 4 ? 400 : test.tier === 3 ? 250 : 120;
      expect(src.length, `${test.id} substantive body >= ${minLen} chars`).toBeGreaterThanOrEqual(
        minLen,
      );
      expect(src, `${test.id} zero stub markers`).not.toMatch(/\b(TODO|FIXME|STUB|NOT_IMPLEMENTED)\b/i);
      expect(src, `${test.id} awaits real operations`).toMatch(/\bawait\b/);
      expect(src, `${test.id} executes real assertions`).toMatch(/\bassert(?:[A-Z]\w*)?\s*\)?\s*\(/);
    }
  });

  it('passes static opaque-box import & zero-suppression audit across src/tiers/, cli.ts, and registry.ts', () => {
    const srcDir = path.join(getE2ERoot(), 'src');
    const filesToAudit = [
      path.join(srcDir, 'cli.ts'),
      path.join(srcDir, 'registry.ts'),
      ...collectTsFiles(path.join(srcDir, 'tiers')),
    ];
    expect(filesToAudit.length).toBeGreaterThanOrEqual(35);

    const internalImportRe =
      /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]*(?:crates\/|packages\/|apps\/|@ratata\/)[^'"]*)['"]/g;
    const forbiddenPatterns: readonly (readonly [string, RegExp])[] = [
      ['eslint_suppression', new RegExp(`\\b${'eslint'}-${'disable'}\\b`)],
      ['ts_ignore_directive', new RegExp(`@${'ts'}-${'ignore'}\\b`)],
      ['ts_nocheck_directive', new RegExp(`@${'ts'}-${'nocheck'}\\b`)],
      ['ts_expect_error_directive', new RegExp(`@${'ts'}-${'expect'}-${'error'}\\b`)],
      ['explicit_any_annotation', new RegExp(`:\\s*${'a'}${'ny'}\\b`)],
      ['explicit_any_cast', new RegExp(`\\b${'as'}\\s+${'a'}${'ny'}\\b`)],
      ['generic_any_arg', new RegExp(`<${'a'}${'ny'}>`)],
      ['array_any_type', new RegExp(`\\b${'a'}${'ny'}\\[\\]`)],
      ['skipped_test', new RegExp(`\\.${'sk'}${'ip'}\\s*\\(`)],
      ['todo_test', new RegExp(`\\.${'to'}${'do'}\\s*\\(`)],
      ['focused_test', new RegExp(`\\.${'on'}${'ly'}\\s*\\(`)],
    ];

    for (const filePath of filesToAudit) {
      const content = fs.readFileSync(filePath, 'utf8');
      const relPath = path.relative(srcDir, filePath);

      const internalMatches = [...content.matchAll(internalImportRe)];
      expect(
        internalMatches.map((m) => m[1]),
        `${relPath} must contain zero internal crate/package/app imports`,
      ).toEqual([]);

      for (const [label, pattern] of forbiddenPatterns) {
        expect(
          pattern.test(content),
          `${relPath} must not contain forbidden pattern "${label}"`,
        ).toBe(false);
      }
    }
  });
});

// =============================================================================
// Block C: cli.ts Pipe-Drain Unit Tests & Real Subprocess Shell-Pipe Regression (> 100 KiB)
// =============================================================================

describe('Block C: cli.ts Pipe-Drain Unit Tests & Real Subprocess Shell-Pipe Regression (> 100 KiB)', () => {
  it('flushStream drains backpressured Writable streams and handles pre-flush, mid-flush, and post-end EPIPE safely', async () => {
    // 1. Backpressure drain
    let bytesWritten = 0;
    const slowStream = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _encoding, callback) {
        setTimeout(() => {
          bytesWritten += chunk.length;
          callback();
        }, 25);
      },
    });
    const ok = slowStream.write(Buffer.alloc(128, 0x41));
    expect(ok).toBe(false);
    expect(slowStream.writableNeedDrain).toBe(true);
    expect(bytesWritten).toBeLessThan(128);
    await flushStream(slowStream);
    expect(bytesWritten).toBe(128);

    // 2. Pre-flush EPIPE guarded via installBrokenPipeGuard (idempotent)
    const preEpipeStream = new Writable({
      highWaterMark: 16,
      write(_chunk, _enc, cb) {
        setTimeout(cb, 50);
      },
    });
    installBrokenPipeGuard(preEpipeStream);
    installBrokenPipeGuard(preEpipeStream); // idempotent
    preEpipeStream.write(Buffer.alloc(64, 0x42));
    const epipeErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    preEpipeStream.emit('error', epipeErr);
    await expect(flushStream(preEpipeStream)).resolves.toBeUndefined();

    // 3. Mid-flush EPIPE while awaiting 'drain'
    const midEpipeStream = new Writable({
      highWaterMark: 16,
      write(_chunk, _enc, _cb) {
        // Intentionally never invoke cb so stream stays backpressured until EPIPE fires
      },
    });
    installBrokenPipeGuard(midEpipeStream);
    midEpipeStream.write(Buffer.alloc(64, 0x43));
    expect(midEpipeStream.writableNeedDrain).toBe(true);
    const flushPromise = flushStream(midEpipeStream);
    process.nextTick(() => {
      midEpipeStream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    });
    await expect(flushPromise).resolves.toBeUndefined();

    // 4. Ended / destroyed stream resolves immediately
    const endedStream = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    endedStream.end();
    await expect(flushStream(endedStream)).resolves.toBeUndefined();

    const destroyedStream = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    destroyedStream.destroy();
    await expect(flushStream(destroyedStream)).resolves.toBeUndefined();
  });

  it('emits > 100 KiB valid JSON via real shell pipe: node --import tsx src/cli.ts --list --tier all --json | cat', async () => {
    const { stdout, stderr } = await execFileAsync(
      'bash',
      ['-o', 'pipefail', '-c', 'node --import tsx src/cli.ts --list --tier all --json | cat'],
      {
        cwd: getE2ERoot(),
        maxBuffer: 4 * 1024 * 1024,
        timeout: 25_000,
      },
    );

    expect(stderr).toBe('');
    expect(Buffer.byteLength(stdout, 'utf8')).toBeGreaterThan(100_000);

    const parsed = JSON.parse(stdout) as {
      schemaVersion: number;
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
      tests: Array<{ id: string }>;
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.total).toBe(158);
    expect(parsed.totalRegistered).toBe(158);
    expect(parsed.byTier).toEqual({ '1': 68, '2': 67, '3': 16, '4': 7 });
    expect(parsed.tests.length).toBe(158);
    expect(new Set(parsed.tests.map((t) => t.id)).size).toBe(158);
  });

  it('drains > 100 KiB JSON cleanly through npm run --silent e2e under forced slow-reader pipe backpressure', async () => {
    const { stdout } = await execFileAsync(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        'npm run --silent e2e -- --list --tier all --json | (sleep 0.15; cat)',
      ],
      {
        cwd: getE2ERoot(),
        maxBuffer: 4 * 1024 * 1024,
        timeout: 25_000,
      },
    );

    expect(Buffer.byteLength(stdout, 'utf8')).toBeGreaterThan(100_000);
    const parsed = JSON.parse(stdout) as {
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
    };
    expect(parsed.total).toBe(158);
    expect(parsed.totalRegistered).toBe(158);
    expect(parsed.byTier).toEqual({ '1': 68, '2': 67, '3': 16, '4': 7 });
  });

  it('handles early pipe close (EPIPE via head -c) cleanly without crashing and preserves exit codes 0 and 1', async () => {
    const resZero = await execFileAsync(
      'bash',
      [
        '-c',
        'node --import tsx src/cli.ts --list --tier all --json | head -c 100 > /dev/null; printf "%s" "${PIPESTATUS[0]}"',
      ],
      { cwd: getE2ERoot(), timeout: 25_000 },
    );
    expect(resZero.stdout).toBe('0');
    expect(resZero.stderr).not.toMatch(/Unhandled|EPIPE/);

    const resOne = await execFileAsync(
      'bash',
      [
        '-c',
        'node --import tsx src/cli.ts --tier 3 --filter T3-01 --binary /nonexistent/ratata-server --json | head -c 20 > /dev/null; printf "%s" "${PIPESTATUS[0]}"',
      ],
      { cwd: getE2ERoot(), timeout: 25_000 },
    );
    expect(resOne.stdout).toBe('1');
    expect(resOne.stderr).not.toMatch(/Unhandled|EPIPE/);
  });
});

// =============================================================================
// Block D: CLI --tier 3, --tier 4, --filter, & Fail-Loud Missing Binary Enforcement
// =============================================================================

describe('Block D: CLI --tier 3, --tier 4, --filter & Fail-Loud Missing Binary', () => {
  it('lists exact Tier 3 (16) and Tier 4 (7) sets via --list --tier {3,4} --json and filters by multi-FA featureAreas', async () => {
    let t3Out = '';
    let t3Err = '';
    const t3Code = await runCliMain(['--list', '--tier', '3', '--json'], {
      stdoutWrite: (c) => {
        t3Out += c;
      },
      stderrWrite: (c) => {
        t3Err += c;
      },
    });
    expect(t3Code).toBe(0);
    expect(t3Err).toBe('');
    const t3Json = JSON.parse(t3Out) as {
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
      tests: Array<{ id: string }>;
    };
    expect(t3Json.total).toBe(16);
    expect(t3Json.totalRegistered).toBe(158);
    expect(t3Json.byTier).toEqual({ '1': 0, '2': 0, '3': 16, '4': 0 });
    expect(t3Json.tests.map((t) => t.id).sort()).toEqual([...EXPECTED_T3_IDS]);

    let t4Out = '';
    let t4Err = '';
    const t4Code = await runCliMain(['--list', '--tier', '4', '--json'], {
      stdoutWrite: (c) => {
        t4Out += c;
      },
      stderrWrite: (c) => {
        t4Err += c;
      },
    });
    expect(t4Code).toBe(0);
    expect(t4Err).toBe('');
    const t4Json = JSON.parse(t4Out) as {
      total: number;
      totalRegistered: number;
      byTier: Record<string, number>;
      tests: Array<{ id: string }>;
    };
    expect(t4Json.total).toBe(7);
    expect(t4Json.totalRegistered).toBe(158);
    expect(t4Json.byTier).toEqual({ '1': 0, '2': 0, '3': 0, '4': 7 });
    expect(t4Json.tests.map((t) => t.id).sort()).toEqual([...EXPECTED_T4_IDS]);

    let filtOut = '';
    const filtCode = await runCliMain(['--list', '--tier', '3', '--filter', 'FA-05', '--json'], {
      stdoutWrite: (c) => {
        filtOut += c;
      },
      stderrWrite: () => undefined,
    });
    expect(filtCode).toBe(0);
    const filtJson = JSON.parse(filtOut) as {
      total: number;
      tests: Array<{ featureArea: FeatureAreaId; featureAreas: FeatureAreaId[] }>;
    };
    expect(filtJson.total).toBeGreaterThanOrEqual(4);
    for (const t of filtJson.tests) {
      expect(t.featureArea === 'FA-05' || t.featureAreas.includes('FA-05')).toBe(true);
    }
  });

  it('fails loudly with exit code 1 (RATATA_BINARY_MISSING) on live Tier 3 and Tier 4 runs when binary is absent', async () => {
    for (const [tierArg, filterArg] of [
      ['3', 'T3-01'],
      ['4', 'T4-01'],
    ] as const) {
      let stdout = '';
      const code = await runCliMain(
        ['--tier', tierArg, '--filter', filterArg, '--binary', '/nonexistent/ratata-server', '--json'],
        {
          stdoutWrite: (c) => {
            stdout += c;
          },
          stderrWrite: () => undefined,
        },
      );
      expect(code).toBe(1);
      const summary = JSON.parse(stdout) as {
        selected: number;
        passed: number;
        errored: number;
        results: Array<{ error?: { code?: string } }>;
      };
      expect(summary.selected).toBe(1);
      expect(summary.passed).toBe(0);
      expect(summary.errored).toBe(1);
      expect(summary.results[0]?.error?.code).toBe('RATATA_BINARY_MISSING');
    }
  });
});

// =============================================================================
// Block E: Live Stateful In-Process HTTP Mock Proof (T3-01, T3-02, T3-05, T3-14 + T4-01)
// =============================================================================

type MockMode = 'conforming' | 'broken';

interface MockKey {
  readonly id: string;
  readonly projectId: string;
  readonly kind: 'public' | 'secret' | 'mcp';
  readonly raw: string;
  readonly prefix: string;
  revoked: boolean;
}

interface MockPerson {
  readonly id: string;
  readonly distinctIds: Set<string>;
  isIdentified: boolean;
  readonly properties: Record<string, unknown>;
}

interface MockGroup {
  readonly groupType: string;
  readonly groupKey: string;
  readonly groupTypeIndex: number;
  readonly properties: Record<string, unknown>;
}

interface MockEvent {
  readonly uuid: string;
  readonly event: string;
  readonly distinctId: string;
  personId: string;
  readonly timestampMs: number;
  readonly properties: Record<string, unknown>;
}

interface MockFlag {
  readonly key: string;
  active: boolean;
  filters: Record<string, unknown>;
}

interface MockCohort {
  readonly id: string;
  readonly name: string;
  readonly isStatic: boolean;
  readonly filters: Record<string, unknown>;
}

interface MockProjectState {
  readonly id: string;
  readonly name: string;
  readonly dedupUuids: Set<string>;
  readonly events: MockEvent[];
  readonly persons: Map<string, MockPerson>;
  readonly distinctToPersonId: Map<string, string>;
  readonly groups: Map<string, MockGroup>;
  readonly flags: Map<string, MockFlag>;
  readonly cohorts: Map<string, MockCohort>;
  nextPersonSeq: number;
  nextCohortSeq: number;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', String(buf.length));
  res.end(buf);
}

async function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function decompressBody(raw: Buffer, encodingHeader: string | undefined): Buffer {
  const enc = (encodingHeader ?? '').toLowerCase().trim();
  if (enc === 'gzip') return Buffer.from(zlib.gunzipSync(raw));
  if (enc === 'zstd') return Buffer.from(zlib.zstdDecompressSync(raw));
  return raw;
}

function utcDateStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function matchPropertyRule(
  rule: Record<string, unknown>,
  props: Record<string, unknown>,
): boolean {
  const key = String(rule['key'] ?? '');
  const op = String(rule['operator'] ?? 'exact');
  const expected = rule['value'];
  const actual = props[key];
  if (op === 'exact') {
    return actual === expected;
  }
  if (op === 'gte') {
    return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
  }
  return false;
}

async function createIntegratedSuiteMockServer(): Promise<{
  readonly baseUrl: string;
  setMode(mode: MockMode): void;
  close(): Promise<void>;
}> {
  let mode: MockMode = 'conforming';
  const sessionCookieToken = `sess_${randomBytes(12).toString('hex')}`;
  const projects = new Map<string, MockProjectState>();
  const keys = new Map<string, MockKey>();
  let nextProjId = 1;
  let nextKeyId = 1;

  const findKeyByRaw = (raw: string | undefined): MockKey | undefined => {
    if (raw === undefined || raw === '') return undefined;
    for (const k of keys.values()) {
      if (k.raw === raw) return k;
    }
    return undefined;
  };

  const extractBearer = (req: http.IncomingMessage): string | undefined => {
    const auth = req.headers['authorization'];
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    return undefined;
  };

  const hasValidSessionCookie = (req: http.IncomingMessage): boolean => {
    const cookie = req.headers['cookie'] ?? '';
    return cookie.includes(`ratata_session=${sessionCookieToken}`);
  };

  const checkAdminAuth = (
    req: http.IncomingMessage,
  ): { readonly ok: boolean; readonly status: number } => {
    if (hasValidSessionCookie(req)) return { ok: true, status: 200 };
    const bearer = extractBearer(req);
    const keyObj = findKeyByRaw(bearer);
    if (keyObj !== undefined && !keyObj.revoked && keyObj.kind === 'secret') {
      return { ok: true, status: 200 };
    }
    if (keyObj !== undefined && keyObj.kind === 'mcp') {
      return { ok: false, status: 403 };
    }
    return { ok: false, status: 401 };
  };

  const getOrCreatePerson = (proj: MockProjectState, distinctId: string): MockPerson => {
    const existingId = proj.distinctToPersonId.get(distinctId);
    if (existingId !== undefined) {
      const existing = proj.persons.get(existingId);
      if (existing !== undefined) return existing;
    }
    const id = `person_${proj.nextPersonSeq++}`;
    const person: MockPerson = {
      id,
      distinctIds: new Set([distinctId]),
      isIdentified: false,
      properties: {},
    };
    proj.persons.set(id, person);
    proj.distinctToPersonId.set(distinctId, id);
    return person;
  };

  const applyProps = (person: MockPerson, props: Record<string, unknown>): void => {
    const setOnce = props['$set_once'];
    if (setOnce !== null && typeof setOnce === 'object' && !Array.isArray(setOnce)) {
      for (const [k, v] of Object.entries(setOnce as Record<string, unknown>)) {
        if (!(k in person.properties)) {
          person.properties[k] = v;
        }
      }
    }
    const setObj = props['$set'];
    if (setObj !== null && typeof setObj === 'object' && !Array.isArray(setObj)) {
      for (const [k, v] of Object.entries(setObj as Record<string, unknown>)) {
        person.properties[k] = v;
      }
    }
  };

  const evaluateSql = (
    proj: MockProjectState,
    sql: string,
    params: readonly unknown[],
  ): { readonly columns: string[]; readonly rows: unknown[][]; readonly truncated: boolean; readonly elapsed_ms: number } => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    const bump = mode === 'broken' ? 99 : 0;

    if (/SELECT COUNT\(\*\) AS total_events, COUNT\(DISTINCT person_id\) AS unique_persons FROM events_v/i.test(norm)) {
      const persons = new Set(proj.events.map((e) => e.personId));
      return {
        columns: ['total_events', 'unique_persons'],
        rows: [[proj.events.length + bump, persons.size]],
        truncated: false,
        elapsed_ms: 1,
      };
    }

    if (/SELECT COUNT\(DISTINCT person_id\) AS sql_dau FROM events_v WHERE .* = \?/i.test(norm)) {
      const day = String(params[0] ?? '');
      const persons = new Set(
        proj.events.filter((e) => utcDateStr(e.timestampMs) === day).map((e) => e.personId),
      );
      return {
        columns: ['sql_dau'],
        rows: [[persons.size + bump]],
        truncated: false,
        elapsed_ms: 1,
      };
    }

    if (/SELECT .* AS day, COUNT\(\*\) AS cnt, COUNT\(DISTINCT person_id\) AS actors FROM events_v WHERE event_name = \? GROUP BY day ORDER BY day ASC/i.test(norm)) {
      const evName = String(params[0] ?? '');
      const byDay = new Map<string, { cnt: number; actors: Set<string> }>();
      for (const ev of proj.events) {
        if (ev.event !== evName) continue;
        const d = utcDateStr(ev.timestampMs);
        const cur = byDay.get(d) ?? { cnt: 0, actors: new Set<string>() };
        cur.cnt += 1;
        cur.actors.add(ev.personId);
        byDay.set(d, cur);
      }
      const sorted = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return {
        columns: ['day', 'cnt', 'actors'],
        rows: sorted.map(([day, info]) => [day, info.cnt + bump, info.actors.size]),
        truncated: false,
        elapsed_ms: 1,
      };
    }

    if (/SELECT event_name, COUNT\(\*\) AS cnt FROM events_v GROUP BY event_name/i.test(norm)) {
      const counts = new Map<string, number>();
      for (const ev of proj.events) {
        counts.set(ev.event, (counts.get(ev.event) ?? 0) + 1);
      }
      const sorted = [...counts.entries()].sort((a, b) =>
        b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      );
      return {
        columns: ['event_name', 'cnt'],
        rows: sorted.map(([name, cnt]) => [name, cnt + bump]),
        truncated: false,
        elapsed_ms: 1,
      };
    }

    const whereEvMatch = /SELECT COUNT\(\*\) AS cnt FROM events_v WHERE event_name = '([^']+)'/i.exec(
      norm,
    );
    if (whereEvMatch?.[1] !== undefined) {
      const targetEv = whereEvMatch[1];
      const cnt = proj.events.filter((e) => e.event === targetEv).length;
      return { columns: ['cnt'], rows: [[cnt]], truncated: false, elapsed_ms: 1 };
    }

    if (/SELECT COUNT\(\*\) AS (cnt|total) FROM events_v/i.test(norm)) {
      const alias = /AS total/i.test(norm) ? 'total' : 'cnt';
      return {
        columns: [alias],
        rows: [[proj.events.length]],
        truncated: false,
        elapsed_ms: 1,
      };
    }

    if (/SELECT COUNT\(\*\) AS cnt FROM groups/i.test(norm)) {
      return { columns: ['cnt'], rows: [[proj.groups.size]], truncated: false, elapsed_ms: 1 };
    }

    if (/SELECT COUNT\(\*\) AS cnt FROM persons/i.test(norm)) {
      return { columns: ['cnt'], rows: [[proj.persons.size]], truncated: false, elapsed_ms: 1 };
    }

    return { columns: ['ok'], rows: [[1]], truncated: false, elapsed_ms: 1 };
  };

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        await readBodyBuffer(req);
        res.setHeader(
          'Set-Cookie',
          `ratata_session=${sessionCookieToken}; HttpOnly; SameSite=Lax; Path=/`,
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // Public batch / capture
      if (method === 'POST' && (pathname === '/api/v1/batch' || pathname === '/api/v1/capture')) {
        const raw = decompressBody(await readBodyBuffer(req), req.headers['content-encoding']);
        const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        const rawKey =
          (typeof req.headers['x-ratata-api-key'] === 'string'
            ? req.headers['x-ratata-api-key']
            : undefined) ??
          extractBearer(req) ??
          (typeof body['api_key'] === 'string' ? body['api_key'] : undefined) ??
          url.searchParams.get('api_key') ??
          undefined;
        const keyObj = findKeyByRaw(rawKey);
        if (keyObj === undefined || keyObj.revoked || keyObj.kind !== 'public') {
          sendJson(res, 401, { error: 'invalid_public_key' });
          return;
        }
        const proj = projects.get(keyObj.projectId);
        if (proj === undefined) {
          sendJson(res, 404, { error: 'project_not_found' });
          return;
        }

        const nowMs = Date.now();
        const sentAtMs =
          typeof body['sent_at'] === 'string' && Number.isFinite(Date.parse(body['sent_at']))
            ? Date.parse(body['sent_at'])
            : undefined;
        const batch = Array.isArray(body['batch']) ? (body['batch'] as Record<string, unknown>[]) : [body];

        let accepted = 0;
        let deduplicated = 0;
        for (const item of batch) {
          const uuid = String(item['uuid'] ?? randomBytes(8).toString('hex'));
          if (mode === 'conforming' && proj.dedupUuids.has(uuid)) {
            deduplicated += 1;
            continue;
          }
          proj.dedupUuids.add(uuid);
          accepted += 1;

          const eventName = String(item['event'] ?? '');
          const distinctId = String(item['distinct_id'] ?? '');
          const props =
            item['properties'] !== null &&
            typeof item['properties'] === 'object' &&
            !Array.isArray(item['properties'])
              ? { ...(item['properties'] as Record<string, unknown>) }
              : {};

          let tsMs =
            typeof item['timestamp'] === 'string' && Number.isFinite(Date.parse(item['timestamp']))
              ? Date.parse(item['timestamp'])
              : nowMs;
          if (sentAtMs !== undefined) {
            const skewMs = sentAtMs - nowMs;
            if (Math.abs(skewMs) > 5_000) {
              tsMs = tsMs - skewMs;
            }
          }

          if (eventName === '$groupidentify') {
            const gType = String(props['$group_type'] ?? 'company');
            const gKey = String(props['$group_key'] ?? '');
            const gSet =
              props['$group_set'] !== null && typeof props['$group_set'] === 'object'
                ? (props['$group_set'] as Record<string, unknown>)
                : {};
            const mapKey = `${gType}:${gKey}`;
            const grp = proj.groups.get(mapKey) ?? {
              groupType: gType,
              groupKey: gKey,
              groupTypeIndex: 0,
              properties: {},
            };
            Object.assign(grp.properties, gSet);
            proj.groups.set(mapKey, grp);
          }

          let person: MockPerson;
          if (eventName === '$identify' && typeof props['$anon_distinct_id'] === 'string') {
            const anonId = props['$anon_distinct_id'];
            const primary = getOrCreatePerson(proj, distinctId);
            const secondaryId = proj.distinctToPersonId.get(anonId);
            if (secondaryId !== undefined && secondaryId !== primary.id) {
              const secondary = proj.persons.get(secondaryId);
              if (secondary !== undefined) {
                for (const d of secondary.distinctIds) {
                  primary.distinctIds.add(d);
                  proj.distinctToPersonId.set(d, primary.id);
                }
                // Preserve earliest $set_once properties from secondary before primary $set
                for (const [k, v] of Object.entries(secondary.properties)) {
                  if (!(k in primary.properties)) {
                    primary.properties[k] = v;
                  }
                }
                if (mode === 'conforming') {
                  for (const ev of proj.events) {
                    if (ev.personId === secondary.id) {
                      ev.personId = primary.id;
                    }
                  }
                }
                proj.persons.delete(secondary.id);
              }
            } else {
              primary.distinctIds.add(anonId);
              proj.distinctToPersonId.set(anonId, primary.id);
            }
            primary.isIdentified = true;
            applyProps(primary, props);
            person = primary;
          } else {
            person = getOrCreatePerson(proj, distinctId);
            if (eventName === '$identify') {
              person.isIdentified = true;
            }
            applyProps(person, props);
          }

          proj.events.push({
            uuid,
            event: eventName,
            distinctId,
            personId: person.id,
            timestampMs: tsMs,
            properties: props,
          });
        }

        sendJson(res, 202, { accepted, deduplicated, warnings: [] });
        return;
      }

      // Public flag evaluation
      if (method === 'POST' && pathname === '/api/v1/flags/evaluate') {
        const raw = await readBodyBuffer(req);
        const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        const rawKey =
          (typeof req.headers['x-ratata-api-key'] === 'string'
            ? req.headers['x-ratata-api-key']
            : undefined) ??
          extractBearer(req) ??
          (typeof body['api_key'] === 'string' ? body['api_key'] : undefined);
        const keyObj = findKeyByRaw(rawKey);
        if (keyObj === undefined || keyObj.revoked || keyObj.kind !== 'public') {
          sendJson(res, 401, { error: 'invalid_public_key' });
          return;
        }
        const proj = projects.get(keyObj.projectId);
        if (proj === undefined) {
          sendJson(res, 404, { error: 'project_not_found' });
          return;
        }

        const distinctId = String(body['distinct_id'] ?? '');
        const personId = proj.distinctToPersonId.get(distinctId);
        const persistedPerson = personId !== undefined ? proj.persons.get(personId) : undefined;
        const reqPersonProps =
          body['person_properties'] !== null && typeof body['person_properties'] === 'object'
            ? (body['person_properties'] as Record<string, unknown>)
            : {};
        const effectivePersonProps: Record<string, unknown> = {
          ...(persistedPerson?.properties ?? {}),
          ...reqPersonProps,
        };

        const reqGroups =
          body['groups'] !== null && typeof body['groups'] === 'object'
            ? (body['groups'] as Record<string, string>)
            : {};
        const reqGroupProps =
          body['group_properties'] !== null && typeof body['group_properties'] === 'object'
            ? (body['group_properties'] as Record<string, Record<string, unknown>>)
            : {};

        const only = Array.isArray(body['only_evaluate_flags'])
          ? new Set((body['only_evaluate_flags'] as unknown[]).map(String))
          : null;

        const flagsOut: Record<string, unknown> = {};
        const payloadsOut: Record<string, unknown> = {};

        for (const flag of proj.flags.values()) {
          if (only !== null && !only.has(flag.key)) continue;
          if (!flag.active) {
            flagsOut[flag.key] = false;
            continue;
          }
          const filters = flag.filters;
          const groups = Array.isArray(filters['groups'])
            ? (filters['groups'] as Record<string, unknown>[])
            : [];
          const payloads =
            filters['payloads'] !== null && typeof filters['payloads'] === 'object'
              ? (filters['payloads'] as Record<string, unknown>)
              : {};

          let matched = mode === 'broken';
          if (mode === 'conforming') {
            for (const grp of groups) {
              const rules = Array.isArray(grp['properties'])
                ? (grp['properties'] as Record<string, unknown>[])
                : [];
              const allRulesMatch = rules.every((r) => {
                if (r['type'] === 'group') {
                  const companyKey = reqGroups['company'];
                  if (companyKey === undefined) return false;
                  const persistedGroup = proj.groups.get(`company:${companyKey}`);
                  const mergedGroupProps = {
                    ...(persistedGroup?.properties ?? {}),
                    ...(reqGroupProps['company'] ?? {}),
                  };
                  return matchPropertyRule(r, mergedGroupProps);
                }
                return matchPropertyRule(r, effectivePersonProps);
              });
              if (allRulesMatch) {
                matched = true;
                break;
              }
            }
          }

          flagsOut[flag.key] = matched;
          if (matched && 'true' in payloads) {
            payloadsOut[flag.key] = payloads['true'];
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

      // Streamable HTTP MCP endpoint
      if (method === 'POST' && pathname === '/mcp') {
        const bearer = extractBearer(req);
        const keyObj = findKeyByRaw(bearer);
        if (
          keyObj === undefined ||
          keyObj.revoked ||
          (keyObj.kind !== 'mcp' && keyObj.kind !== 'secret')
        ) {
          sendJson(res, 401, { error: 'unauthorized_mcp_key' });
          return;
        }
        const rpc = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
          id?: number | string;
          method: string;
          params?: Record<string, unknown>;
        };
        if (rpc.method === 'notifications/initialized') {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (rpc.method === 'initialize') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'ratata-mock-mcp', version: '1.0.0' },
            },
          });
          return;
        }
        if (rpc.method === 'tools/list') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id ?? 1,
            result: {
              tools: [
                {
                  name: 'list_tables_and_schema',
                  description: 'List schema',
                  inputSchema: { type: 'object', properties: { project_id: { type: 'string' } } },
                },
                {
                  name: 'run_readonly_sql',
                  description: 'Run readonly SQL',
                  inputSchema: {
                    type: 'object',
                    properties: { project_id: { type: 'string' }, sql: { type: 'string' } },
                  },
                },
              ],
            },
          });
          return;
        }
        if (rpc.method === 'tools/call') {
          const toolName = String(rpc.params?.['name'] ?? '');
          const args = (rpc.params?.['arguments'] as Record<string, unknown> | undefined) ?? {};
          const pid = String(args['project_id'] ?? keyObj.projectId);
          const proj = projects.get(pid);
          if (proj === undefined) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: { isError: true, content: [{ type: 'text', text: 'project not found' }] },
            });
            return;
          }
          if (toolName === 'list_tables_and_schema') {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      tables: [
                        {
                          name: 'events_v',
                          columns: ['uuid', 'event_name', 'distinct_id', 'person_id', 'ts_ms', 'props_json'],
                        },
                      ],
                    }),
                  },
                ],
              },
            });
            return;
          }
          if (toolName === 'run_readonly_sql') {
            const sqlRes = evaluateSql(proj, String(args['sql'] ?? ''), []);
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpc.id ?? 1,
              result: { content: [{ type: 'text', text: JSON.stringify(sqlRes) }] },
            });
            return;
          }
        }
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          error: { code: -32601, message: 'method not found' },
        });
        return;
      }

      // All /api/admin/* endpoints require admin cookie or rat_sk_*
      if (pathname.startsWith('/api/admin/')) {
        const auth = checkAdminAuth(req);
        if (!auth.ok) {
          sendJson(res, auth.status, { error: 'unauthorized' });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/projects') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const id = `proj_${nextProjId++}`;
          const proj: MockProjectState = {
            id,
            name: String(body['name'] ?? id),
            dedupUuids: new Set(),
            events: [],
            persons: new Map(),
            distinctToPersonId: new Map(),
            groups: new Map(),
            flags: new Map(),
            cohorts: new Map(),
            nextPersonSeq: 1,
            nextCohortSeq: 1,
          };
          projects.set(id, proj);
          sendJson(res, 201, { id, name: proj.name });
          return;
        }

        const projMatch = /^\/api\/admin\/projects\/([^/]+)(\/.*)$/.exec(pathname);
        if (projMatch === null || projMatch[1] === undefined || projMatch[2] === undefined) {
          sendJson(res, 404, { error: 'not_found' });
          return;
        }
        const pid = decodeURIComponent(projMatch[1]);
        const sub = projMatch[2];
        const proj = projects.get(pid);
        if (proj === undefined) {
          sendJson(res, 404, { error: 'project_not_found' });
          return;
        }

        // Keys CRUD
        if (sub === '/keys' && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const rawKind = String(body['kind'] ?? body['type'] ?? body['scope'] ?? 'public');
          const kind: MockKey['kind'] =
            rawKind === 'mcp'
              ? 'mcp'
              : rawKind === 'secret' || rawKind === 'admin'
                ? 'secret'
                : 'public';
          const prefix = kind === 'mcp' ? 'rat_mcp_' : kind === 'secret' ? 'rat_sk_' : 'rat_pk_';
          const rawKey = `${prefix}${randomBytes(16).toString('hex')}`;
          const id = `key_${nextKeyId++}`;
          const rec: MockKey = {
            id,
            projectId: pid,
            kind,
            raw: rawKey,
            prefix: rawKey.slice(0, 14),
            revoked: false,
          };
          keys.set(id, rec);
          sendJson(res, 201, { id, key: rawKey, kind, prefix: rec.prefix });
          return;
        }

        if (sub === '/keys' && method === 'GET') {
          const list = [...keys.values()]
            .filter((k) => k.projectId === pid)
            .map((k) => ({ id: k.id, kind: k.kind, prefix: k.prefix, revoked: k.revoked }));
          sendJson(res, 200, { keys: list });
          return;
        }

        const keyDelMatch = /^\/keys\/([^/]+)$/.exec(sub);
        if (keyDelMatch?.[1] !== undefined && method === 'DELETE') {
          const kid = decodeURIComponent(keyDelMatch[1]);
          const rec = keys.get(kid);
          if (rec !== undefined && mode === 'conforming') {
            rec.revoked = true;
          }
          res.statusCode = 204;
          res.end();
          return;
        }

        // Flags CRUD
        if (sub === '/flags' && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const key = String(body['key'] ?? '');
          proj.flags.set(key, {
            key,
            active: Boolean(body['active'] ?? true),
            filters: (body['filters'] as Record<string, unknown> | undefined) ?? {},
          });
          sendJson(res, 201, { key, active: true });
          return;
        }

        // Persons Explorer
        if (sub === '/persons' && method === 'GET') {
          const persons = [...proj.persons.values()].map((p) => ({
            id: p.id,
            distinct_ids: [...p.distinctIds],
            is_identified: p.isIdentified,
            properties: p.properties,
          }));
          sendJson(res, 200, { persons, next_cursor: null });
          return;
        }

        const personDetailMatch = /^\/persons\/([^/]+)$/.exec(sub);
        if (personDetailMatch?.[1] !== undefined && method === 'GET') {
          const p = proj.persons.get(decodeURIComponent(personDetailMatch[1]));
          if (p === undefined) {
            sendJson(res, 404, { error: 'person_not_found' });
            return;
          }
          sendJson(res, 200, {
            person: {
              id: p.id,
              distinct_ids: [...p.distinctIds],
              is_identified: p.isIdentified,
              properties: p.properties,
            },
          });
          return;
        }

        // Groups Explorer
        if (sub === '/groups' && method === 'GET') {
          const groups = [...proj.groups.values()].map((g) => ({
            group_type: g.groupType,
            group_key: g.groupKey,
            group_type_index: g.groupTypeIndex,
            properties: g.properties,
          }));
          sendJson(res, 200, { groups, next_cursor: null });
          return;
        }

        // Events Explorer
        if (sub === '/events' && method === 'GET') {
          const filterPersonId = url.searchParams.get('person_id');
          const filterDistinctId = url.searchParams.get('distinct_id');
          const filterEvent = url.searchParams.get('event');
          const filtered = proj.events.filter((e) => {
            if (filterPersonId !== null && e.personId !== filterPersonId) return false;
            if (filterDistinctId !== null && e.distinctId !== filterDistinctId) return false;
            if (filterEvent !== null && e.event !== filterEvent) return false;
            return true;
          });
          sendJson(res, 200, {
            events: filtered.map((e) => ({
              uuid: e.uuid,
              event: e.event,
              distinct_id: e.distinctId,
              person_id: e.personId,
              timestamp: new Date(e.timestampMs).toISOString(),
              properties: e.properties,
            })),
            next_cursor: null,
          });
          return;
        }

        // Cohorts
        if (sub === '/cohorts' && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const id = `cohort_${proj.nextCohortSeq++}`;
          const cohort: MockCohort = {
            id,
            name: String(body['name'] ?? id),
            isStatic: Boolean(body['is_static']),
            filters: (body['filters'] as Record<string, unknown> | undefined) ?? {},
          };
          proj.cohorts.set(id, cohort);
          const rules = Array.isArray(cohort.filters['properties'])
            ? (cohort.filters['properties'] as Record<string, unknown>[])
            : [];
          const count = [...proj.persons.values()].filter((p) =>
            rules.every((r) => matchPropertyRule(r, p.properties)),
          ).length;
          sendJson(res, 201, { cohort: { id, name: cohort.name, is_static: cohort.isStatic, count } });
          return;
        }

        if (sub === '/cohorts' && method === 'GET') {
          const list = [...proj.cohorts.values()].map((c) => {
            const rules = Array.isArray(c.filters['properties'])
              ? (c.filters['properties'] as Record<string, unknown>[])
              : [];
            const count = [...proj.persons.values()].filter((p) =>
              rules.every((r) => matchPropertyRule(r, p.properties)),
            ).length;
            return { id: c.id, name: c.name, is_static: c.isStatic, count };
          });
          sendJson(res, 200, { cohorts: list });
          return;
        }

        // Analytics: Overview
        if (sub === '/analytics/overview' && method === 'GET') {
          const dateFrom = url.searchParams.get('date_from') ?? '1970-01-01';
          const dateTo = url.searchParams.get('date_to') ?? utcDateStr(Date.now());
          const inRange = proj.events.filter((e) => {
            const d = utcDateStr(e.timestampMs);
            return d >= dateFrom && d <= dateTo;
          });
          const toMs = Date.parse(`${dateTo}T00:00:00.000Z`);
          const wauFrom = utcDateStr(toMs - 6 * 86_400_000);
          const mauFrom = utcDateStr(toMs - 29 * 86_400_000);
          const dauSet = new Set(
            inRange.filter((e) => utcDateStr(e.timestampMs) === dateTo).map((e) => e.personId),
          );
          const wauSet = new Set(
            inRange
              .filter((e) => {
                const d = utcDateStr(e.timestampMs);
                return d >= wauFrom && d <= dateTo;
              })
              .map((e) => e.personId),
          );
          const mauSet = new Set(
            inRange
              .filter((e) => {
                const d = utcDateStr(e.timestampMs);
                return d >= mauFrom && d <= dateTo;
              })
              .map((e) => e.personId),
          );
          const counts = new Map<string, number>();
          for (const e of inRange) {
            counts.set(e.event, (counts.get(e.event) ?? 0) + 1);
          }
          const topEvents = [...counts.entries()]
            .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
            .map(([event, count]) => ({ event, count }));
          sendJson(res, 200, {
            dau: dauSet.size,
            wau: wauSet.size,
            mau: mauSet.size,
            total_events: inRange.length,
            top_events: topEvents,
          });
          return;
        }

        // Analytics: Trends
        if (sub === '/analytics/trends' && method === 'GET') {
          const evFilter = url.searchParams.get('event');
          const dateFrom = url.searchParams.get('date_from') ?? '1970-01-01';
          const dateTo = url.searchParams.get('date_to') ?? '9999-12-31';
          const buckets = new Map<string, { count: number; users: Set<string> }>();
          for (const e of proj.events) {
            if (evFilter !== null && e.event !== evFilter) continue;
            const d = utcDateStr(e.timestampMs);
            if (d < dateFrom || d > dateTo) continue;
            const b = buckets.get(d) ?? { count: 0, users: new Set<string>() };
            b.count += 1;
            b.users.add(e.personId);
            buckets.set(d, b);
          }
          const series = [...buckets.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([date, info]) => ({ date, count: info.count, unique_users: info.users.size }));
          sendJson(res, 200, { series });
          return;
        }

        // Analytics: Acquisition
        if (sub === '/analytics/acquisition' && method === 'GET') {
          const dateFrom = url.searchParams.get('date_from') ?? '1970-01-01';
          const dateTo = url.searchParams.get('date_to') ?? '9999-12-31';
          const utms = new Map<string, number>();
          const landings = new Map<string, number>();
          for (const e of proj.events) {
            if (e.event !== '$pageview') continue;
            const d = utcDateStr(e.timestampMs);
            if (d < dateFrom || d > dateTo) continue;
            if (typeof e.properties['utm_source'] === 'string') {
              const s = e.properties['utm_source'];
              utms.set(s, (utms.get(s) ?? 0) + 1);
            }
            if (typeof e.properties['$pathname'] === 'string') {
              const p = e.properties['$pathname'];
              landings.set(p, (landings.get(p) ?? 0) + 1);
            }
          }
          sendJson(res, 200, {
            utm_sources: [...utms.entries()].map(([utm_source, count]) => ({ utm_source, count })),
            landing_pages: [...landings.entries()].map(([landing_page, count]) => ({
              landing_page,
              count,
            })),
          });
          return;
        }

        // Analytics: Funnels
        if ((sub === '/analytics/funnels' || sub === '/funnels') && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const rawSteps = Array.isArray(body['steps']) ? (body['steps'] as unknown[]) : [];
          const stepNames = rawSteps.map((s) =>
            typeof s === 'string' ? s : String((s as Record<string, unknown>)['event'] ?? ''),
          );
          const windowMs = Number(body['window_seconds'] ?? 3_600) * 1_000;
          const dateFrom = String(body['date_from'] ?? '1970-01-01');
          const dateTo = String(body['date_to'] ?? '9999-12-31');

          const byPerson = new Map<string, MockEvent[]>();
          for (const e of proj.events) {
            const d = utcDateStr(e.timestampMs);
            if (d < dateFrom || d > dateTo) continue;
            const arr = byPerson.get(e.personId) ?? [];
            arr.push(e);
            byPerson.set(e.personId, arr);
          }

          const counts = stepNames.map(() => 0);
          for (const evs of byPerson.values()) {
            evs.sort((a, b) => a.timestampMs - b.timestampMs);
            let stepIdx = 0;
            let firstStepTs = 0;
            for (const ev of evs) {
              if (stepIdx >= stepNames.length) break;
              if (ev.event === stepNames[stepIdx]) {
                if (stepIdx === 0) {
                  firstStepTs = ev.timestampMs;
                  counts[0] = (counts[0] ?? 0) + 1;
                  stepIdx += 1;
                } else if (ev.timestampMs - firstStepTs <= windowMs) {
                  counts[stepIdx] = (counts[stepIdx] ?? 0) + 1;
                  stepIdx += 1;
                }
              }
            }
          }
          const step0 = counts[0] ?? 0;
          sendJson(res, 200, {
            steps: stepNames.map((event, idx) => ({
              event,
              count: counts[idx] ?? 0,
              conversion_rate: step0 > 0 ? (counts[idx] ?? 0) / step0 : 0,
            })),
          });
          return;
        }

        // Analytics: Retention
        if ((sub === '/analytics/retention' || sub === '/retention') && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as Record<
            string,
            unknown
          >;
          const birthEv = String(body['birth_event'] ?? '');
          const returnEv = String(body['return_event'] ?? '');
          const totalPeriods = Number(body['total_periods'] ?? 8);
          const dateFrom = String(body['date_from'] ?? '1970-01-01');
          const dateTo = String(body['date_to'] ?? '9999-12-31');

          const firstBirthDay = new Map<string, string>();
          for (const e of proj.events) {
            if (e.event !== birthEv) continue;
            const d = utcDateStr(e.timestampMs);
            if (d < dateFrom || d > dateTo) continue;
            const cur = firstBirthDay.get(e.personId);
            if (cur === undefined || d < cur) {
              firstBirthDay.set(e.personId, d);
            }
          }

          const returnDaysByPerson = new Map<string, Set<string>>();
          for (const e of proj.events) {
            if (e.event !== returnEv) continue;
            const set = returnDaysByPerson.get(e.personId) ?? new Set<string>();
            set.add(utcDateStr(e.timestampMs));
            returnDaysByPerson.set(e.personId, set);
          }

          const cohortsMap = new Map<string, string[]>();
          for (const [personId, bDay] of firstBirthDay.entries()) {
            const arr = cohortsMap.get(bDay) ?? [];
            arr.push(personId);
            cohortsMap.set(bDay, arr);
          }

          const cohorts = [...cohortsMap.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([cohortDate, members]) => {
              const bMs = Date.parse(`${cohortDate}T00:00:00.000Z`);
              const values = Array.from({ length: totalPeriods }, (_, p) => {
                if (p === 0) return members.length;
                const targetDay = utcDateStr(bMs + p * 86_400_000);
                return members.filter((pidMember) =>
                  returnDaysByPerson.get(pidMember)?.has(targetDay),
                ).length;
              });
              return { date: cohortDate, values };
            });

          sendJson(res, 200, { cohorts });
          return;
        }

        // SQL Console Schema & Query
        if (sub === '/sql/schema' && method === 'GET') {
          sendJson(res, 200, {
            tables: [
              {
                name: 'events_v',
                columns: ['uuid', 'event_name', 'distinct_id', 'person_id', 'ts_ms', 'props_json'],
              },
              { name: 'persons', columns: ['id', 'is_identified', 'properties'] },
              { name: 'groups', columns: ['group_type', 'group_key', 'properties'] },
            ],
          });
          return;
        }

        if (sub === '/sql/query' && method === 'POST') {
          const body = JSON.parse((await readBodyBuffer(req)).toString('utf8')) as {
            sql?: string;
            params?: unknown[];
          };
          const result = evaluateSql(proj, String(body.sql ?? ''), body.params ?? []);
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 404, { error: 'route_not_found' });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, {
        error: 'mock_internal_error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    setMode(next: MockMode) {
      mode = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Block E: Live Stateful HTTP Mock Proof for Representative Tier 3 & Tier 4 Tests', () => {
  let mock: Awaited<ReturnType<typeof createIntegratedSuiteMockServer>>;

  beforeAll(async () => {
    mock = await createIntegratedSuiteMockServer();
  });

  afterAll(async () => {
    await mock.close();
  });

  it('passes T3-01, T3-02, T3-05, T3-14, and T4-01 against conforming stateful mock (5/5 PASS) and fails 100% via E2EAssertionError against broken mock (5/5 FAIL, 0 errored)', async () => {
    const allTests = getAllTests();
    const byId = new Map(allTests.map((t) => [t.id, t]));
    const selectedTests: E2ETestCase[] = [];

    for (const id of LIVE_MOCK_TEST_IDS) {
      const found = byId.get(id);
      expect(found, `Expected representative test ${id} in getAllTests()`).toBeDefined();
      expect(
        found?.requirements.isolatedServer,
        `${id} must omit isolatedServer so runSuite({ baseUrl }) executes live`,
      ).not.toBe(true);
      if (found !== undefined) {
        selectedTests.push(found);
      }
    }

    const baseRunnerOpts = {
      tier: 'all' as const,
      filterRegex: null,
      filterRaw: null,
      failFast: false,
      timeoutMs: 15_000,
      timeoutExplicit: true,
      binaryPath: undefined,
      baseUrl: mock.baseUrl,
      json: true,
    };

    // 1. Conforming mode -> 5/5 PASS
    mock.setMode('conforming');
    const conformingSummary = await runSuite(selectedTests, baseRunnerOpts, {
      stdoutWrite: () => undefined,
      stderrWrite: () => undefined,
    });
    expect(conformingSummary.selected).toBe(5);
    expect(conformingSummary.passed, JSON.stringify(conformingSummary.results)).toBe(5);
    expect(conformingSummary.failed).toBe(0);
    expect(conformingSummary.errored).toBe(0);

    // 2. Broken mode -> 5/5 FAIL via E2EAssertionError (0 passed, 0 errored)
    mock.setMode('broken');
    const brokenSummary = await runSuite(selectedTests, baseRunnerOpts, {
      stdoutWrite: () => undefined,
      stderrWrite: () => undefined,
    });
    expect(brokenSummary.selected).toBe(5);
    expect(brokenSummary.passed).toBe(0);
    expect(brokenSummary.failed, JSON.stringify(brokenSummary.results)).toBe(5);
    expect(brokenSummary.errored).toBe(0);
    for (const res of brokenSummary.results) {
      expect(res.status, `${res.id} must fail via E2EAssertionError`).toBe('fail');
      expect(res.error?.code, `${res.id} must expose structured E2EAssertionError code`).toMatch(
        /^[A-Z0-9_]+$/,
      );
    }
  });
});
