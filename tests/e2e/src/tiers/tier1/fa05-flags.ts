import {
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertJsonShape,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractOptionalBoolean,
  extractOptionalString,
  generateUuidV7,
  ingestBatch,
  makeEvent,
  mapConcurrent,
  pollUntil,
  waitForGroup,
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

export const fa05FlagsTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA05-01',
    name: 'Admin Feature Flag CRUD lifecycle & instant kill-switch toggle',
    description:
      'Creates an active feature flag with JSON payload via Admin API, evaluates it via /api/v1/flags/evaluate, toggles active=false as an instant kill switch, deletes the flag, and verifies removal.',
    tier: 1,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'crud', 'kill-switch'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa05-01');
      const flagKey = 't1_checkout_v2';

      const createRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'Checkout V2',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: { badge: 'new', version: 2 } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA05-01 createFlag');

      const listRes = await ctx.http.listFlags(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T1-FA05-01 listFlags');
      const listed = extractArray(listRes.json, ['flags', 'items', 'data', 'results'], 'listFlags');
      const createdEntry = listed
        .map((item, idx) => asRecord(item, `listFlags[${idx}]`))
        .find((f) => extractOptionalString(f, ['key']) === flagKey);
      assertDefined(createdEntry, `Expected "${flagKey}" in listFlags`);
      assertEqual(extractOptionalBoolean(createdEntry, ['active']), true, 'flag active=true');

      const eval1 = await ctx.http.evaluateFlags(
        { distinct_id: 'crud_user_1' },
        { apiKey: proj.publicKey },
      );
      assertStatus(eval1, 200, 'T1-FA05-01 evaluate active flag');
      const eval1Body = assertFlagEvalResponse(eval1.json, 'T1-FA05-01 eval1');
      assertEqual(eval1Body.errors_while_computing_flags, false, 'no flag computation errors');
      assertEqual(eval1Body.flags[flagKey], true, 'active 100% flag evaluates true');
      assertEqual(
        eval1Body.payloads[flagKey],
        { badge: 'new', version: 2 },
        'JSON payload matches configured payload',
      );

      // Instant kill-switch toggle
      const patchRes = await ctx.http.updateFlag(
        proj.projectId,
        flagKey,
        { active: false },
        proj.adminAuth,
      );
      assertStatus(patchRes, 200, 'T1-FA05-01 kill-switch PATCH');

      const eval2 = await ctx.http.evaluateFlags(
        { distinct_id: 'crud_user_1' },
        { apiKey: proj.publicKey },
      );
      assertStatus(eval2, 200, 'T1-FA05-01 evaluate disabled flag');
      const eval2Body = assertFlagEvalResponse(eval2.json, 'T1-FA05-01 eval2');
      assertEqual(eval2Body.flags[flagKey], false, 'disabled flag must evaluate false');
      assertEqual(
        eval2Body.payloads[flagKey],
        undefined,
        'disabled flag must not return payload (docs/protocol.md § 3.3)',
      );

      // Delete flag
      const delRes = await ctx.http.deleteFlag(proj.projectId, flagKey, proj.adminAuth);
      assertStatus(delRes, [200, 204], 'T1-FA05-01 deleteFlag');

      const afterListRes = await ctx.http.listFlags(proj.projectId, proj.adminAuth);
      assertStatus(afterListRes, 200, 'T1-FA05-01 listFlags after delete');
      const afterList = extractArray(
        afterListRes.json,
        ['flags', 'items', 'data', 'results'],
        'listFlags after delete',
      );
      assert(
        !afterList.some((item) => extractOptionalString(asRecord(item, 'flag'), ['key']) === flagKey),
        `Deleted flag "${flagKey}" must no longer appear in listFlags`,
      );

      const eval3 = await ctx.http.evaluateFlags(
        { distinct_id: 'crud_user_1' },
        { apiKey: proj.publicKey },
      );
      assertStatus(eval3, 200, 'T1-FA05-01 evaluate after delete');
      const eval3Body = assertFlagEvalResponse(eval3.json, 'T1-FA05-01 eval3');
      assert(
        eval3Body.flags[flagKey] === undefined || eval3Body.flags[flagKey] === false,
        `Deleted flag must not evaluate true, got ${String(eval3Body.flags[flagKey])}`,
      );
    },
  },
  {
    id: 'T1-FA05-02',
    name: 'Deterministic 60-bit SHA-1 rollout bucketing (0%, 50%, 100% & canonical vector threshold)',
    description:
      'Verifies exact canonical SHA-1 bucketing threshold for ("my-flag", "user_123") at 13% vs 12%, plus 0%/50%/100% rollout distribution and 100% repeatability across 200 distinct users.',
    tier: 1,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['flags', 'sha1', 'rollout', 'deterministic'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa05-02');

      const createSimpleFlag = async (key: string, rolloutPct: number): Promise<void> => {
        const res = await ctx.http.createFlag(
          proj.projectId,
          {
            key,
            name: key,
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: rolloutPct }],
              multivariate: null,
              payloads: {},
              aggregation_group_type_index: null,
            },
          },
          proj.adminAuth,
        );
        assertStatus(res, [200, 201], `createFlag(${key})`);
      };

      await createSimpleFlag('rollout_zero', 0);
      await createSimpleFlag('rollout_full', 100);
      await createSimpleFlag('rollout_half', 50);
      // Canonical vector: flag_hash("my-flag", "user_123", "") = 0.1220836134113677 (in (12%, 13%])
      await createSimpleFlag('my-flag', 13);

      const vec13Res = await ctx.http.evaluateFlags(
        { distinct_id: 'user_123', only_evaluate_flags: ['my-flag'] },
        { apiKey: proj.publicKey },
      );
      assertStatus(vec13Res, 200, 'golden vector 13%');
      assertEqual(
        assertFlagEvalResponse(vec13Res.json, 'golden vector 13%').flags['my-flag'],
        true,
        'flag_hash("my-flag","user_123","") ≈ 0.1221 must be true at 13%',
      );

      const patch12Res = await ctx.http.updateFlag(
        proj.projectId,
        'my-flag',
        {
          filters: {
            groups: [{ properties: [], rollout_percentage: 12 }],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(patch12Res, 200, 'patch my-flag to 12%');

      const vec12Res = await ctx.http.evaluateFlags(
        { distinct_id: 'user_123', only_evaluate_flags: ['my-flag'] },
        { apiKey: proj.publicKey },
      );
      assertStatus(vec12Res, 200, 'golden vector 12%');
      assertEqual(
        assertFlagEvalResponse(vec12Res.json, 'golden vector 12%').flags['my-flag'],
        false,
        'flag_hash("my-flag","user_123","") ≈ 0.1221 must be false at 12%',
      );

      // 200-user rollout distribution with bounded concurrency (<= 16, well under ConcurrencyLimitLayer(128))
      const users = Array.from({ length: 200 }, (_, i) => `rollout_u_${String(i).padStart(3, '0')}`);
      const results = await mapConcurrent(users, 16, async (distinctId) => {
        const res = await ctx.http.evaluateFlags(
          {
            distinct_id: distinctId,
            only_evaluate_flags: ['rollout_zero', 'rollout_full', 'rollout_half'],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `eval for ${distinctId}`);
        const body = assertFlagEvalResponse(res.json, `eval(${distinctId})`);
        assertEqual(body.errors_while_computing_flags, false, `no errors for ${distinctId}`);
        return {
          distinctId,
          zero: body.flags['rollout_zero'],
          full: body.flags['rollout_full'],
          half: body.flags['rollout_half'],
        };
      });

      let zeroTrue = 0;
      let fullTrue = 0;
      let halfTrue = 0;
      const firstPassHalf = new Map<string, boolean>();
      for (const r of results) {
        if (r.zero === true) zeroTrue += 1;
        if (r.full === true) fullTrue += 1;
        if (r.half === true) halfTrue += 1;
        assert(typeof r.half === 'boolean', `rollout_half must be boolean for ${r.distinctId}`);
        firstPassHalf.set(r.distinctId, r.half);
      }

      assertEqual(zeroTrue, 0, '0% rollout must evaluate false for all 200 users');
      assertEqual(fullTrue, 200, '100% rollout must evaluate true for all 200 users');
      assertInRange(halfTrue, 70, 130, '50% SHA-1 rollout over N=200');

      // Deterministic repeatability check on first 20 users (2 extra passes)
      const sampleUsers = users.slice(0, 20);
      for (let pass = 1; pass <= 2; pass++) {
        await mapConcurrent(sampleUsers, 10, async (distinctId) => {
          const res = await ctx.http.evaluateFlags(
            { distinct_id: distinctId, only_evaluate_flags: ['rollout_half'] },
            { apiKey: proj.publicKey },
          );
          assertStatus(res, 200, `repeat pass ${pass} for ${distinctId}`);
          const body = assertFlagEvalResponse(res.json, `repeat(${distinctId})`);
          assertEqual(
            body.flags['rollout_half'],
            firstPassHalf.get(distinctId),
            `deterministic rollout_half on repeat pass ${pass} for ${distinctId}`,
          );
        });
      }
    },
  },
  {
    id: 'T1-FA05-03',
    name: 'Multivariate flag variants (control/variant_a/variant_b) & JSON payload delivery',
    description:
      'Verifies 3-arm multivariate flag variant distribution, exact JSON payload pairing, canonical variant SHA-1 vector ("my-flag", "user_123", "variant"), and deterministic repeatability.',
    tier: 1,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['flags', 'multivariate', 'payloads'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa05-03');
      const expectedPayloads: Record<string, Readonly<Record<string, unknown>>> = {
        control: { layout: 'classic', steps: 3 },
        variant_a: { layout: 'express', steps: 1 },
        variant_b: { layout: 'drawer', steps: 2 },
      };

      const createMvRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'checkout_mv',
          name: 'Checkout Multivariate',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 34 },
                { key: 'variant_a', rollout_percentage: 33 },
                { key: 'variant_b', rollout_percentage: 33 },
              ],
            },
            payloads: expectedPayloads,
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createMvRes, [200, 201], 'create checkout_mv');

      // Golden vector: flag_hash("my-flag", "user_123", "variant") = 0.4209100363480280 >= 0.40 -> variant_a
      const createVecRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'my-flag',
          name: 'Golden Variant Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 40 },
                { key: 'variant_a', rollout_percentage: 60 },
              ],
            },
            payloads: { control: { arm: 'c' }, variant_a: { arm: 'a' } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createVecRes, [200, 201], 'create golden multivariate my-flag');

      const vecRes = await ctx.http.evaluateFlags(
        { distinct_id: 'user_123', only_evaluate_flags: ['my-flag'] },
        { apiKey: proj.publicKey },
      );
      assertStatus(vecRes, 200, 'golden variant eval');
      const vecBody = assertFlagEvalResponse(vecRes.json, 'golden variant eval');
      assertEqual(
        vecBody.flags['my-flag'],
        'variant_a',
        'flag_hash("my-flag","user_123","variant") ≈ 0.4209 must select variant_a for 40/60 split',
      );
      assertEqual(vecBody.payloads['my-flag'], { arm: 'a' }, 'golden variant payload');

      // 120-user distribution across 3 variants
      const users = Array.from({ length: 120 }, (_, i) => `mv_user_${String(i).padStart(3, '0')}`);
      const counts: Record<string, number> = { control: 0, variant_a: 0, variant_b: 0 };
      const firstAssignments = new Map<string, string>();

      const evalResults = await mapConcurrent(users, 16, async (distinctId) => {
        const res = await ctx.http.evaluateFlags(
          { distinct_id: distinctId, only_evaluate_flags: ['checkout_mv'] },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `mv eval ${distinctId}`);
        const body = assertFlagEvalResponse(res.json, `mv eval ${distinctId}`);
        return { distinctId, variant: body.flags['checkout_mv'], payload: body.payloads['checkout_mv'] };
      });

      for (const r of evalResults) {
        assert(
          typeof r.variant === 'string' && r.variant in expectedPayloads,
          `Expected valid variant key for ${r.distinctId}, got ${String(r.variant)}`,
        );
        assertEqual(
          r.payload,
          expectedPayloads[r.variant],
          `payload matches variant "${r.variant}" for ${r.distinctId}`,
        );
        counts[r.variant] = (counts[r.variant] ?? 0) + 1;
        firstAssignments.set(r.distinctId, r.variant);
      }

      assertInRange(counts['control'] ?? 0, 18, 62, 'control variant count over N=120');
      assertInRange(counts['variant_a'] ?? 0, 18, 62, 'variant_a count over N=120');
      assertInRange(counts['variant_b'] ?? 0, 18, 62, 'variant_b count over N=120');

      // Repeatability on first 15 users
      await mapConcurrent(users.slice(0, 15), 10, async (distinctId) => {
        const res = await ctx.http.evaluateFlags(
          { distinct_id: distinctId, only_evaluate_flags: ['checkout_mv'] },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `mv repeat ${distinctId}`);
        const body = assertFlagEvalResponse(res.json, `mv repeat ${distinctId}`);
        const expectedVar = firstAssignments.get(distinctId);
        assertDefined(expectedVar, `saved variant for ${distinctId}`);
        assertEqual(body.flags['checkout_mv'], expectedVar, `deterministic variant for ${distinctId}`);
        assertEqual(
          body.payloads['checkout_mv'],
          expectedPayloads[expectedVar],
          `deterministic payload for ${distinctId}`,
        );
      });
    },
  },
  {
    id: 'T1-FA05-04',
    name: 'Property-based targeting rules (exact, icontains, gt/lte, semver_gte, in, is_set) via request & persisted properties',
    description:
      'Verifies all 6 property operator families against request-time person_properties (matching, non-matching, exact bounds) and persisted SQLite person properties via $identify/$set.',
    tier: 1,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'targeting', 'operators', 'person-properties'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa05-04');

      const flagSpecs = [
        {
          key: 'rule_exact',
          properties: [{ key: 'plan', operator: 'exact', value: 'enterprise', type: 'person' }],
        },
        {
          key: 'rule_icontains',
          properties: [{ key: 'email', operator: 'icontains', value: '@acme.io', type: 'person' }],
        },
        {
          key: 'rule_num_bounds',
          properties: [
            { key: 'seats', operator: 'gt', value: 10, type: 'person' },
            { key: 'seats', operator: 'lte', value: 50, type: 'person' },
          ],
        },
        {
          key: 'rule_semver',
          properties: [{ key: 'app_version', operator: 'semver_gte', value: '2.4.0', type: 'person' }],
        },
        {
          key: 'rule_in',
          properties: [
            { key: 'country', operator: 'in', value: ['US', 'DE', 'JP'], type: 'person' },
          ],
        },
        {
          key: 'rule_is_set',
          properties: [{ key: 'beta_opt_in', operator: 'is_set', type: 'person' }],
        },
      ] as const;

      for (const spec of flagSpecs) {
        const res = await ctx.http.createFlag(
          proj.projectId,
          {
            key: spec.key,
            name: spec.key,
            active: true,
            filters: {
              groups: [{ properties: [...spec.properties], rollout_percentage: 100 }],
              multivariate: null,
              payloads: {},
              aggregation_group_type_index: null,
            },
          },
          proj.adminAuth,
        );
        assertStatus(res, [200, 201], `createFlag(${spec.key})`);
      }

      // Part A: request-time person_properties (matching)
      const matchRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'prop_req_match',
          person_properties: {
            plan: 'enterprise',
            email: 'Alice@ACME.IO',
            seats: 25,
            app_version: '2.4.1',
            country: 'DE',
            beta_opt_in: true,
          },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(matchRes, 200, 'request-time match');
      const matchBody = assertFlagEvalResponse(matchRes.json, 'request-time match');
      for (const spec of flagSpecs) {
        assertEqual(matchBody.flags[spec.key], true, `matching request must enable ${spec.key}`);
      }

      // Part A: request-time person_properties (non-matching)
      const missRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'prop_req_miss',
          person_properties: {
            plan: 'free',
            email: 'bob@other.org',
            seats: 51,
            app_version: '2.3.9',
            country: 'BR',
          },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(missRes, 200, 'request-time miss');
      const missBody = assertFlagEvalResponse(missRes.json, 'request-time miss');
      for (const spec of flagSpecs) {
        assertEqual(missBody.flags[spec.key], false, `non-matching request must disable ${spec.key}`);
      }

      // Exact boundary checks: seats=50 (<= 50 true) vs seats=10 (> 10 false)
      const bound50 = await ctx.http.evaluateFlags(
        {
          distinct_id: 'prop_bound_50',
          person_properties: { seats: 50 },
          only_evaluate_flags: ['rule_num_bounds'],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(bound50, 200, 'bound seats=50');
      assertEqual(
        assertFlagEvalResponse(bound50.json, 'bound seats=50').flags['rule_num_bounds'],
        true,
        'seats=50 must satisfy gt 10 AND lte 50',
      );

      const bound10 = await ctx.http.evaluateFlags(
        {
          distinct_id: 'prop_bound_10',
          person_properties: { seats: 10 },
          only_evaluate_flags: ['rule_num_bounds'],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(bound10, 200, 'bound seats=10');
      assertEqual(
        assertFlagEvalResponse(bound10.json, 'bound seats=10').flags['rule_num_bounds'],
        false,
        'seats=10 must NOT satisfy strict gt 10',
      );

      // Part B: persisted person properties (evaluated WITHOUT passing person_properties)
      const capRes = await ctx.http.capture(
        {
          uuid: generateUuidV7(),
          event: '$identify',
          distinct_id: 'prop_persisted_user',
          properties: {
            $set: {
              plan: 'enterprise',
              email: 'ops@acme.io',
              seats: 20,
              app_version: '3.0.0',
              country: 'US',
              beta_opt_in: 'enabled',
            },
          },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(capRes, 202, 'capture persisted person properties');

      const persistedEval = await pollUntil(
        async () => {
          const res = await ctx.http.evaluateFlags(
            { distinct_id: 'prop_persisted_user' },
            { apiKey: proj.publicKey },
          );
          assertStatus(res, 200, 'persisted props eval');
          return assertFlagEvalResponse(res.json, 'persisted props eval');
        },
        (body) => body.flags['rule_exact'] === true,
        {
          signal: ctx.signal,
          description: 'persisted person properties to flush and match rule_exact',
          timeoutMs: 5_000,
          intervalMs: 100,
        },
      );

      for (const spec of flagSpecs) {
        assertEqual(
          persistedEval.flags[spec.key],
          true,
          `persisted person must enable ${spec.key} without request-time overrides`,
        );
      }
    },
  },
  {
    id: 'T1-FA05-05',
    name: 'B2B group-targeted feature flags (groups, group_properties) & only_evaluate_flags selective evaluation',
    description:
      'Registers group type "company" at index 0, verifies group property targeting, consistent group-key SHA-1 bucketing across 6 distinct users in one org, and selective flag filtering via only_evaluate_flags.',
    tier: 1,
    featureArea: 'FA-05',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['flags', 'groups', 'b2b', 'selective-eval'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa05-05');

      // Seed B2B group type 'company' first so group_type_mappings assigns index 0
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: 'grp_seed_1',
            properties: {
              $group_type: 'company',
              $group_key: 'acme',
              $group_set: { plan: 'enterprise', seats: 50 },
            },
          }),
          makeEvent({
            event: '$groupidentify',
            distinct_id: 'grp_seed_2',
            properties: {
              $group_type: 'company',
              $group_key: 'starter_co',
              $group_set: { plan: 'free', seats: 3 },
            },
          }),
        ],
        { context: 'T1-FA05-05 seed company groups' },
      );
      await waitForGroup(ctx, proj, 'company', 'acme');

      const createSso = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'b2b_sso',
          name: 'B2B SSO',
          active: true,
          filters: {
            aggregation_group_type_index: 0,
            groups: [
              {
                properties: [
                  {
                    key: 'plan',
                    operator: 'exact',
                    value: 'enterprise',
                    type: 'group',
                    group_type_index: 0,
                  },
                ],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: { true: { provider: 'saml' } },
          },
        },
        proj.adminAuth,
      );
      assertStatus(createSso, [200, 201], 'create b2b_sso');

      const createHalf = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'b2b_half_rollout',
          name: 'B2B 50% Rollout',
          active: true,
          filters: {
            aggregation_group_type_index: 0,
            groups: [{ properties: [], rollout_percentage: 50 }],
            multivariate: null,
            payloads: {},
          },
        },
        proj.adminAuth,
      );
      assertStatus(createHalf, [200, 201], 'create b2b_half_rollout');

      const createUnrelated = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'unrelated_always_on',
          name: 'Unrelated Always On',
          active: true,
          filters: {
            aggregation_group_type_index: null,
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: {},
          },
        },
        proj.adminAuth,
      );
      assertStatus(createUnrelated, [200, 201], 'create unrelated_always_on');

      // Group property targeting: enterprise vs free org
      const acmeRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'user_a',
          groups: { company: 'acme' },
          group_properties: { company: { plan: 'enterprise', seats: 50 } },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(acmeRes, 200, 'eval b2b_sso enterprise');
      const acmeBody = assertFlagEvalResponse(acmeRes.json, 'eval b2b_sso enterprise');
      assertEqual(acmeBody.flags['b2b_sso'], true, 'acme enterprise enables b2b_sso');
      assertEqual(acmeBody.payloads['b2b_sso'], { provider: 'saml' }, 'b2b_sso payload');

      const starterRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'user_b',
          groups: { company: 'starter_co' },
          group_properties: { company: { plan: 'free', seats: 3 } },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(starterRes, 200, 'eval b2b_sso free');
      const starterBody = assertFlagEvalResponse(starterRes.json, 'eval b2b_sso free');
      assertEqual(starterBody.flags['b2b_sso'], false, 'starter_co free disables b2b_sso');

      // Group-key bucketing consistency across 6 distinct users in company:acme
      const orgUsers = ['grp_u_1', 'grp_u_2', 'grp_u_3', 'grp_u_4', 'grp_u_5', 'grp_u_6'];
      const orgResults = await mapConcurrent(orgUsers, 6, async (distinctId) => {
        const res = await ctx.http.evaluateFlags(
          {
            distinct_id: distinctId,
            groups: { company: 'acme' },
            only_evaluate_flags: ['b2b_half_rollout'],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `group bucketing ${distinctId}`);
        const val = assertFlagEvalResponse(res.json, `group bucketing ${distinctId}`).flags[
          'b2b_half_rollout'
        ];
        assert(typeof val === 'boolean', `b2b_half_rollout must be boolean for ${distinctId}`);
        return val;
      });
      const firstOrgVal = orgResults[0];
      assertDefined(firstOrgVal, 'first org user result');
      for (let i = 1; i < orgResults.length; i++) {
        assertEqual(
          orgResults[i],
          firstOrgVal,
          `all users in company:acme must hash identically (index ${i})`,
        );
      }

      // Selective evaluation via only_evaluate_flags
      const selRes = await ctx.http.evaluateFlags(
        {
          distinct_id: 'user_a',
          groups: { company: 'acme' },
          group_properties: { company: { plan: 'enterprise' } },
          only_evaluate_flags: ['b2b_sso'],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(selRes, 200, 'selective evaluation');
      const selBody = assertFlagEvalResponse(selRes.json, 'selective evaluation');
      assertEqual(selBody.flags['b2b_sso'], true, 'requested flag evaluated');
      assert(
        !('unrelated_always_on' in selBody.flags),
        'only_evaluate_flags must exclude unrelated_always_on',
      );
      assert(
        !('b2b_half_rollout' in selBody.flags),
        'only_evaluate_flags must exclude b2b_half_rollout',
      );
      assertJsonObject(selRes, 'selective eval JSON');
    },
  },
];
