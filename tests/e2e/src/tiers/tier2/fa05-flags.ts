import { createHash } from 'node:crypto';
import {
  assert,
  assertEqual,
  assertInRange,
  assertJsonShape,
  assertLatencyUnder,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  ingestBatch,
  makeEvent,
  mapConcurrent,
  recentPastIso,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

function assertFlagEvalResponse(
  resJson: unknown,
  context: string,
): {
  readonly flags: Record<string, unknown>;
  readonly payloads: Record<string, unknown>;
  readonly errors_while_computing_flags: boolean;
  readonly request_id: string;
} {
  const body = assertJsonShape(
    resJson,
    ['flags', 'payloads', 'errors_while_computing_flags', 'request_id'],
    context,
  );
  const flags = asRecord(body['flags'], `${context}.flags`);
  const payloads = asRecord(body['payloads'], `${context}.payloads`);
  const errs = body['errors_while_computing_flags'];
  const requestId = body['request_id'];
  assert(
    typeof errs === 'boolean',
    `[${context}] errors_while_computing_flags must be boolean, got ${typeof errs}`,
  );
  assert(
    typeof requestId === 'string' && requestId.trim().length > 0,
    `[${context}] request_id must be non-empty string`,
  );
  return {
    flags,
    payloads,
    errors_while_computing_flags: errs,
    request_id: requestId,
  };
}

/**
 * Canonical 60-bit SHA-1 flag bucketing formula from docs/protocol.md § 3.2.
 * Used solely to choose deterministic opposite-bucket test actor IDs before $identify.
 */
function computeCanonicalFlagHash(prefix: string, actor: string, salt = ''): number {
  const digest = createHash('sha1').update(`${prefix}.${actor}${salt}`, 'utf8').digest();
  const top60 = digest.readBigUInt64BE(0) >> 4n;
  return Number(top60) / Number(0x0fff_ffff_ffff_ffffn);
}

export const fa05FlagsTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA05-01',
    name: 'Regex ReDoS protection (catastrophic backtracking cap < 500 ms)',
    description:
      'Evaluates flags with catastrophic nested-quantifier and backreference regex/not_regex rules against a 32-"a" adversarial haystack, asserting < 500 ms latency, safe false evaluation for both regex and not_regex, sibling healthy flag unaffected, and /healthz ok.',
    tier: 2,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'regex', 'redos', 'security', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa05-01');

      const flagDefs: readonly Record<string, unknown>[] = [
        {
          key: 'redos_nested',
          name: 'ReDoS Nested Quantifier',
          active: true,
          filters: {
            groups: [
              {
                properties: [{ key: 'bio', operator: 'regex', value: '(a+)+$', type: 'person' }],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        {
          key: 'redos_backref_regex',
          name: 'ReDoS Backref Regex',
          active: true,
          filters: {
            groups: [
              {
                properties: [
                  { key: 'bio', operator: 'regex', value: '(a+)+\\1$', type: 'person' },
                ],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        {
          key: 'redos_backref_not_regex',
          name: 'ReDoS Backref Not-Regex',
          active: true,
          filters: {
            groups: [
              {
                properties: [
                  { key: 'bio', operator: 'not_regex', value: '(a+)+\\1$', type: 'person' },
                ],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        {
          key: 'healthy_control_flag',
          name: 'Healthy Control Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: { healthy: true } },
            aggregation_group_type_index: null,
          },
        },
      ];

      for (const def of flagDefs) {
        const res = await ctx.http.createFlag(proj.projectId, def, proj.adminAuth);
        assertStatus(res, [200, 201], `createFlag(${String(def['key'])})`);
      }

      const evilInput = `${'a'.repeat(32)}!`;
      const evalRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'redos_probe_1',
          person_properties: { bio: evilInput },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(evalRes, 200, 'T2-FA05-01 ReDoS eval HTTP 200');
      assertLatencyUnder(evalRes.durationMs, 500, 'ReDoS flag eval must return < 500 ms');

      const body = assertFlagEvalResponse(evalRes.json, 'T2-FA05-01 eval');
      assertEqual(
        body.flags['redos_nested'],
        false,
        'catastrophic (a+)+$ must evaluate false safely',
      );
      assertEqual(
        body.flags['redos_backref_regex'],
        false,
        'backtracking (a+)+\\1$ regex must evaluate false safely',
      );
      assertEqual(
        body.flags['redos_backref_not_regex'],
        false,
        'disallowed/limit-exceeded pattern must return false for not_regex too (docs/protocol.md § 3.3)',
      );
      assertEqual(
        body.flags['healthy_control_flag'],
        true,
        'sibling healthy flag must still evaluate true',
      );
      assertEqual(
        body.payloads['healthy_control_flag'],
        { healthy: true },
        'sibling healthy payload intact',
      );

      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA05-01 post-ReDoS /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'server healthy after ReDoS probe');
    },
  },
  {
    id: 'T2-FA05-02',
    name: 'Invalid Flag CRUD validation (duplicate key, bad weights, out-of-bounds rollout, 404 delete)',
    description:
      'Validates Admin Flag CRUD rejections for duplicate flag key, multivariate weights summing > 100%, duplicate variant keys, out-of-range rollout percentages (< 0 and > 100), empty key, and deleting a nonexistent flag (404), leaving only the single valid flag persisted.',
    tier: 2,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'crud', 'validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa05-02');

      // 1. Valid baseline flag
      const baselineRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'dup_flag_key',
          name: 'Baseline Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 50 }],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(baselineRes, [200, 201], 'baseline valid flag creation');

      // 2. Duplicate key -> 400 or 409
      const dupRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'dup_flag_key',
          name: 'Duplicate Key Flag',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
        },
        proj.adminAuth,
      );
      assertStatus(dupRes, [400, 409], 'duplicate flag key rejected');

      // 3. Variant weights summing > 100% -> 400
      const overWeightRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'bad_weights_flag',
          name: 'Over 100% Weights',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'a', rollout_percentage: 60 },
                { key: 'b', rollout_percentage: 60 },
              ],
            },
          },
        },
        proj.adminAuth,
      );
      assertStatus(overWeightRes, 400, 'variant weights > 100% rejected');

      // 4. Duplicate variant keys -> 400
      const dupVariantRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'dup_variant_keys_flag',
          name: 'Duplicate Variant Keys',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'same', rollout_percentage: 40 },
                { key: 'same', rollout_percentage: 40 },
              ],
            },
          },
        },
        proj.adminAuth,
      );
      assertStatus(dupVariantRes, 400, 'duplicate variant keys rejected');

      // 5. Rollout < 0 -> 400
      const negRolloutRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'neg_rollout_flag',
          name: 'Negative Rollout',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: -10 }] },
        },
        proj.adminAuth,
      );
      assertStatus(negRolloutRes, 400, 'negative rollout rejected');

      // 6. Rollout > 100 -> 400
      const highRolloutRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'high_rollout_flag',
          name: 'Over 100 Rollout',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: 101 }] },
        },
        proj.adminAuth,
      );
      assertStatus(highRolloutRes, 400, 'rollout > 100 rejected');

      // 7. Empty key -> 400
      const emptyKeyRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: '',
          name: 'Empty Key',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
        },
        proj.adminAuth,
      );
      assertStatus(emptyKeyRes, 400, 'empty flag key rejected');

      // 8. Delete nonexistent flag -> 404
      const delMissingRes = await ctx.http.deleteFlag(
        proj.projectId,
        'nonexistent_flag_xyz',
        proj.adminAuth,
      );
      assertStatus(delMissingRes, 404, 'delete nonexistent flag returns 404');

      // 9. List flags confirms ONLY baseline dup_flag_key persisted
      const listRes = await ctx.http.listFlags(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'listFlags after invalid creates');
      const flags = extractArray(listRes.json, ['flags', 'items', 'data', 'results'], 'listFlags');
      assertEqual(flags.length, 1, 'only 1 valid flag must exist in project');
      const onlyFlag = asRecord(flags[0], 'flags[0]');
      assertEqual(onlyFlag['key'], 'dup_flag_key', 'persisted flag is baseline dup_flag_key');
    },
  },
  {
    id: 'T2-FA05-03',
    name: 'Partial multivariate weights (< 100% unassigned bucket) & negative property operators',
    description:
      'Evaluates a 30%/30% multivariate flag across 200 users verifying ~40% unassigned/false bucket with no payload, and verifies negative/boundary operators (not_regex, is_not, not_in, is_not_set, semver_lt including SemVer 2.0.0 prerelease and build metadata).',
    tier: 2,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['flags', 'multivariate', 'operators', 'negative-ops', 'semver'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa05-03');

      // Part A: Partial multivariate weights (30% variant_a, 30% variant_b, 40% unassigned)
      const mvRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'partial_mv',
          name: 'Partial Multivariate',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'variant_a', rollout_percentage: 30 },
                { key: 'variant_b', rollout_percentage: 30 },
              ],
            },
            payloads: { variant_a: { arm: 'a' }, variant_b: { arm: 'b' } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(mvRes, [200, 201], 'create partial_mv');

      const users = Array.from({ length: 200 }, (_, i) => `partial_u_${String(i).padStart(3, '0')}`);
      const evals = await mapConcurrent(users, 16, async (uid) => {
        const res = await ctx.http.evaluateFlags(
          { distinct_id: uid, only_evaluate_flags: ['partial_mv'] },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `partial_mv eval for ${uid}`);
        return assertFlagEvalResponse(res.json, `partial_mv ${uid}`);
      });

      let countA = 0;
      let countB = 0;
      let countUnassigned = 0;
      for (const ev of evals) {
        const val = ev.flags['partial_mv'];
        if (val === 'variant_a') {
          countA += 1;
          assertEqual(ev.payloads['partial_mv'], { arm: 'a' }, 'variant_a payload');
        } else if (val === 'variant_b') {
          countB += 1;
          assertEqual(ev.payloads['partial_mv'], { arm: 'b' }, 'variant_b payload');
        } else {
          assert(
            val === false || val === null || val === undefined,
            `unassigned partial multivariate bucket must be false/null/undefined, got ${String(val)}`,
          );
          assertEqual(ev.payloads['partial_mv'], undefined, 'unassigned bucket has no payload');
          countUnassigned += 1;
        }
      }

      assertEqual(countA + countB + countUnassigned, 200, 'all 200 evaluations accounted for');
      assertInRange(countA, 32, 88, 'variant_a ~30% of 200');
      assertInRange(countB, 32, 88, 'variant_b ~30% of 200');
      assertInRange(countUnassigned, 50, 110, 'unassigned ~40% of 200');

      // Part B: Negative & SemVer boundary operators
      const opFlags: readonly {
        readonly key: string;
        readonly prop: Record<string, unknown>;
      }[] = [
        {
          key: 'op_not_regex',
          prop: { key: 'email', operator: 'not_regex', value: '^blocked_.*@spam\\.io$', type: 'person' },
        },
        {
          key: 'op_is_not',
          prop: { key: 'plan', operator: 'is_not', value: 'free', type: 'person' },
        },
        {
          key: 'op_not_in',
          prop: { key: 'country', operator: 'not_in', value: ['KP', 'IR'], type: 'person' },
        },
        {
          key: 'op_is_not_set',
          prop: { key: 'opt_out_beta', operator: 'is_not_set', type: 'person' },
        },
        {
          key: 'op_semver_lt',
          prop: { key: 'app_version', operator: 'semver_lt', value: '2.0.0', type: 'person' },
        },
      ];

      for (const spec of opFlags) {
        const res = await ctx.http.createFlag(
          proj.projectId,
          {
            key: spec.key,
            name: spec.key,
            active: true,
            filters: {
              groups: [{ properties: [spec.prop], rollout_percentage: 100 }],
              multivariate: null,
              payloads: {},
              aggregation_group_type_index: null,
            },
          },
          proj.adminAuth,
        );
        assertStatus(res, [200, 201], `create ${spec.key}`);
      }

      const opKeys = opFlags.map((f) => f.key);

      // Matching actor -> all 5 true
      const matchRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'op_match_actor',
          person_properties: {
            email: 'alice@acme.com',
            plan: 'pro',
            country: 'US',
            app_version: '1.9.9',
          },
          only_evaluate_flags: opKeys,
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(matchRes, 200, 'matching negative operators');
      const matchBody = assertFlagEvalResponse(matchRes.json, 'matching negative operators');
      for (const key of opKeys) {
        assertEqual(matchBody.flags[key], true, `${key} must evaluate true for matching actor`);
      }

      // Non-matching actor -> all 5 false
      const nonMatchRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'op_nonmatch_actor',
          person_properties: {
            email: 'blocked_bot@spam.io',
            plan: 'free',
            country: 'IR',
            opt_out_beta: true,
            app_version: '2.0.0',
          },
          only_evaluate_flags: opKeys,
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(nonMatchRes, 200, 'non-matching negative operators');
      const nonMatchBody = assertFlagEvalResponse(
        nonMatchRes.json,
        'non-matching negative operators',
      );
      for (const key of opKeys) {
        assertEqual(
          nonMatchBody.flags[key],
          false,
          `${key} must evaluate false for non-matching actor`,
        );
      }

      // SemVer 2.0.0 build-metadata & prerelease boundaries
      const buildMetaRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'semver_build_meta',
          person_properties: { app_version: '2.0.0+build.42' },
          only_evaluate_flags: ['op_semver_lt'],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(buildMetaRes, 200, 'semver build metadata eval');
      assertEqual(
        assertFlagEvalResponse(buildMetaRes.json, 'semver build metadata').flags['op_semver_lt'],
        false,
        '2.0.0+build.42 is NOT < 2.0.0 (SemVer 2.0.0 §10 build metadata precedence invariance)',
      );

      const prereleaseRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'semver_prerelease',
          person_properties: { app_version: '2.0.0-alpha.1' },
          only_evaluate_flags: ['op_semver_lt'],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(prereleaseRes, 200, 'semver prerelease eval');
      assertEqual(
        assertFlagEvalResponse(prereleaseRes.json, 'semver prerelease').flags['op_semver_lt'],
        true,
        '2.0.0-alpha.1 IS < 2.0.0 per SemVer 2.0.0',
      );
    },
  },
  {
    id: 'T2-FA05-04',
    name: 'Public /api/v1/flags/evaluate boundary & auth cases',
    description:
      'Tests missing/empty/whitespace distinct_id (400), unknown and empty only_evaluate_flags (200 without errors), invalid/missing API key (401), and malformed JSON body (400) on POST /api/v1/flags/evaluate.',
    tier: 2,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'public-api', 'auth', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa05-04');

      const createRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'real_flag',
          name: 'Real Flag',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'create real_flag');

      // 1-3. Missing, empty, whitespace-only distinct_id -> 400
      assertStatus(
        await ctx.http.evaluateFlags({}, { apiKey: proj.publicKey }),
        400,
        'missing distinct_id -> 400',
      );
      assertStatus(
        await ctx.http.evaluateFlags({ distinct_id: '' }, { apiKey: proj.publicKey }),
        400,
        'empty distinct_id -> 400',
      );
      assertStatus(
        await ctx.http.evaluateFlags({ distinct_id: '   ' }, { apiKey: proj.publicKey }),
        400,
        'whitespace distinct_id -> 400',
      );

      // 4. Unknown only_evaluate_flags -> 200 without evaluating unrelated real_flag
      const unknownOnlyRes = await ctx.http.evaluateFlags(
        { distinct_id: 'user_ok', only_evaluate_flags: ['nonexistent_flag_abc'] },
        { apiKey: proj.publicKey },
      );
      assertStatus(unknownOnlyRes, 200, 'unknown only_evaluate_flags -> 200');
      const unknownBody = assertFlagEvalResponse(unknownOnlyRes.json, 'unknown only_evaluate_flags');
      assertEqual(unknownBody.errors_while_computing_flags, false, 'no computation error');
      assert(!('real_flag' in unknownBody.flags), 'unrelated real_flag excluded');
      const unknownVal = unknownBody.flags['nonexistent_flag_abc'];
      assert(
        unknownVal === undefined || unknownVal === false,
        `unknown flag must be undefined or false, got ${String(unknownVal)}`,
      );

      // 5. Empty only_evaluate_flags: [] -> 200
      const emptyOnlyRes = await ctx.http.evaluateFlags(
        { distinct_id: 'user_ok', only_evaluate_flags: [] },
        { apiKey: proj.publicKey },
      );
      assertStatus(emptyOnlyRes, 200, 'empty only_evaluate_flags -> 200');
      const emptyOnlyBody = assertFlagEvalResponse(emptyOnlyRes.json, 'empty only_evaluate_flags');
      assertEqual(emptyOnlyBody.errors_while_computing_flags, false, 'no error on empty list');

      // 6-7. Invalid / missing API key -> 401
      assertStatus(
        await ctx.http.evaluateFlags(
          { distinct_id: 'user_ok' },
          { apiKey: 'rat_pk_0000000000000000000000000000dead' },
        ),
        401,
        'invalid rat_pk_* -> 401',
      );
      assertStatus(
        await ctx.http.evaluateFlags({ distinct_id: 'user_ok' }, { keyTransport: 'none' }),
        401,
        'missing API key -> 401',
      );

      // 8. Malformed JSON -> 400
      const badJsonRes = await ctx.http.request('POST', '/api/v1/flags/evaluate', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: '{bad-json',
      });
      assertStatus(badJsonRes, 400, 'malformed JSON on /api/v1/flags/evaluate -> 400');
    },
  },
  {
    id: 'T2-FA05-05',
    name: 'Cross-project flag isolation & experience continuity (anon_distinct_id / hash_key_overrides)',
    description:
      'Verifies strict tenant isolation between two projects sharing identical flag keys, and verifies ensure_experience_continuity preserves an anonymous user\'s true bucket across $identify both with and without anon_distinct_id while a non-continuity control flag re-buckets.',
    tier: 2,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'isolation', 'experience-continuity'],
    async run(ctx) {
      const projA = await bootstrapProject(ctx, 't2-fa05-05-a');
      const projB = await bootstrapProject(ctx, 't2-fa05-05-b');

      // Part A: Cross-project flag isolation
      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          {
            key: 'proj_a_only',
            name: 'Proj A Only',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 100 }],
              payloads: { true: { src: 'A' } },
            },
          },
          projA.adminAuth,
        ),
        [200, 201],
        'create proj_a_only',
      );
      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          {
            key: 'shared_flag_key',
            name: 'Shared A',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 100 }],
              payloads: { true: { proj: 'A' } },
            },
          },
          projA.adminAuth,
        ),
        [200, 201],
        'create shared_flag_key in A',
      );

      assertStatus(
        await ctx.http.createFlag(
          projB.projectId,
          {
            key: 'proj_b_only',
            name: 'Proj B Only',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 100 }],
              payloads: { true: { src: 'B' } },
            },
          },
          projB.adminAuth,
        ),
        [200, 201],
        'create proj_b_only',
      );
      assertStatus(
        await ctx.http.createFlag(
          projB.projectId,
          {
            key: 'shared_flag_key',
            name: 'Shared B',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 0 }],
              payloads: {},
            },
          },
          projB.adminAuth,
        ),
        [200, 201],
        'create shared_flag_key in B',
      );

      const evalARes = await ctx.http.evaluateFlags(
        { distinct_id: 'iso_actor' },
        { apiKey: projA.publicKey },
      );
      assertStatus(evalARes, 200, 'T2-FA05-05 evaluateFlags Project A');
      const evalA = assertFlagEvalResponse(evalARes.json, 'Project A flags');
      assertEqual(evalA.flags['proj_a_only'], true, 'projA sees proj_a_only');
      assertEqual(evalA.payloads['proj_a_only'], { src: 'A' }, 'proj_a_only payload');
      assertEqual(evalA.flags['shared_flag_key'], true, 'projA shared_flag_key === true');
      assertEqual(evalA.payloads['shared_flag_key'], { proj: 'A' }, 'projA shared payload');
      assert(!('proj_b_only' in evalA.flags), 'projA must NOT see proj_b_only');

      const evalBRes = await ctx.http.evaluateFlags(
        { distinct_id: 'iso_actor' },
        { apiKey: projB.publicKey },
      );
      assertStatus(evalBRes, 200, 'T2-FA05-05 evaluateFlags Project B');
      const evalB = assertFlagEvalResponse(evalBRes.json, 'Project B flags');
      assertEqual(evalB.flags['proj_b_only'], true, 'projB sees proj_b_only');
      assertEqual(evalB.payloads['proj_b_only'], { src: 'B' }, 'proj_b_only payload');
      assertEqual(evalB.flags['shared_flag_key'], false, 'projB shared_flag_key === false');
      assert(!('proj_a_only' in evalB.flags), 'projB must NOT see proj_a_only');

      // Part B: Experience continuity across $identify
      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          {
            key: 'cont_flag',
            name: 'Continuity Flag',
            active: true,
            ensure_experience_continuity: true,
            filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
          },
          projA.adminAuth,
        ),
        [200, 201],
        'create cont_flag',
      );
      assertStatus(
        await ctx.http.createFlag(
          projA.projectId,
          {
            key: 'no_cont_flag',
            name: 'No Continuity Control Flag',
            active: true,
            ensure_experience_continuity: false,
            filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
          },
          projA.adminAuth,
        ),
        [200, 201],
        'create no_cont_flag',
      );

      let anonTrue = '';
      for (let i = 0; i < 500; i++) {
        const candidate = `anon_cont_${i}`;
        if (computeCanonicalFlagHash('cont_flag', candidate) < 0.25) {
          anonTrue = candidate;
          break;
        }
      }
      assert(anonTrue !== '', 'failed to find anonTrue < 0.25');

      let userFalse = '';
      for (let i = 0; i < 500; i++) {
        const candidate = `user_cont_${i}`;
        if (
          computeCanonicalFlagHash('cont_flag', candidate) > 0.75 &&
          computeCanonicalFlagHash('no_cont_flag', candidate) > 0.75
        ) {
          userFalse = candidate;
          break;
        }
      }
      assert(userFalse !== '', 'failed to find userFalse > 0.75 on both flags');

      // Pre-login eval on anonTrue
      const preRes = await ctx.http.evaluateFlags(
        { distinct_id: anonTrue, only_evaluate_flags: ['cont_flag'] },
        { apiKey: projA.publicKey },
      );
      assertStatus(preRes, 200, 'pre-login cont_flag eval');
      assertEqual(
        assertFlagEvalResponse(preRes.json, 'pre-login').flags['cont_flag'],
        true,
        'anonTrue evaluates true before login',
      );

      // Identify userFalse <- anonTrue and wait for merge commit
      await ingestBatch(
        ctx,
        projA,
        [
          makeEvent({
            event: '$identify',
            distinct_id: userFalse,
            timestamp: recentPastIso(5),
            properties: { $anon_distinct_id: anonTrue },
          }),
        ],
        { context: 'T2-FA05-05 $identify continuity' },
      );
      await waitForPerson(ctx, projA, userFalse, (p) => p.distinct_ids.includes(anonTrue));

      // Post-login eval WITH anon_distinct_id
      const postWithAnonRes = await ctx.http.evaluateFlags(
        {
          distinct_id: userFalse,
          anon_distinct_id: anonTrue,
          only_evaluate_flags: ['cont_flag', 'no_cont_flag'],
        },
        { apiKey: projA.publicKey },
      );
      assertStatus(postWithAnonRes, 200, 'post-login eval with anon_distinct_id');
      const postWithAnon = assertFlagEvalResponse(postWithAnonRes.json, 'post-login with anon');
      assertEqual(
        postWithAnon.flags['cont_flag'],
        true,
        'experience continuity must preserve pre-login true bucket via anon_distinct_id',
      );
      assertEqual(
        postWithAnon.flags['no_cont_flag'],
        false,
        'non-continuity flag hashes userFalse directly (> 0.75 -> false)',
      );

      // Subsequent post-login eval WITHOUT anon_distinct_id (persisted hash_key_override)
      const postFollowUpRes = await ctx.http.evaluateFlags(
        { distinct_id: userFalse, only_evaluate_flags: ['cont_flag'] },
        { apiKey: projA.publicKey },
      );
      assertStatus(postFollowUpRes, 200, 'post-login eval without anon_distinct_id');
      assertEqual(
        assertFlagEvalResponse(postFollowUpRes.json, 'post-login follow-up').flags['cont_flag'],
        true,
        'persisted hash_key_override must retain pre-login true bucket without anon_distinct_id',
      );
    },
  },
];
