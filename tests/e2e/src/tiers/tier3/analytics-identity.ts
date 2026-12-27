import {
  assert,
  assertDefined,
  assertEqual,
  assertJsonObject,
  assertLatencyUnder,
  assertMonotonicNonIncreasing,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  assertConversionRateMatches,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractCohort,
  extractCohortsList,
  extractEventsPage,
  extractGroupsPage,
  extractNumber,
  extractPersonsPage,
  extractString,
  generateUuidV7,
  getSqlCell,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  mapConcurrent,
  pollUntil,
  recentPastIso,
  uniqueId,
  utcNoonIso,
  utcNoonMs,
  waitForEventUuids,
  waitForGroup,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';
import {
  assertFlagEvalResponse,
  detectEventsViewColumns,
  extractDailyTrendSeries,
  extractFunnelSteps,
} from './shared.js';

export const tier3AnalyticsIdentityTests: readonly E2ETestCase[] = [
  {
    id: 'T3-01',
    name: 'Anonymous-to-identified cross-session activation funnel stitching (FA-02 + FA-01 + FA-04)',
    description:
      'Ingests pre-login anonymous events (plain JSON & gzip) and post-login authenticated events stitched via $identify, verifying unified person counts and exact 3-step ordered funnel [4, 3, 2] under 300 ms.',
    tier: 3,
    featureArea: 'FA-02',
    featureAreas: ['FA-02', 'FA-01', 'FA-04'],
    projectFeatures: [6, 7, 8, 12],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'identity', 'funnels', 'ingestion'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-01-funnel-stitch');
      const baseMs = Date.now();
      const t0 = utcNoonMs(1, 0, baseMs);
      const tsAt = (sec: number): string => new Date(t0 + sec * 1_000).toISOString();

      const anon1 = uniqueId('anon1');
      const auth1 = uniqueId('auth1');
      const anon2 = uniqueId('anon2');
      const auth2 = uniqueId('auth2');
      const anon3 = uniqueId('anon3');
      const auth3 = uniqueId('auth3');
      const anon4 = uniqueId('anon4');

      const s1a = generateUuidV7(t0);
      const s1b = generateUuidV7(t0 + 60_000);
      const s2a = generateUuidV7(t0 + 10_000);
      const s2b = generateUuidV7(t0 + 70_000);
      const s3a = generateUuidV7(t0 + 20_000);
      const s3b = generateUuidV7(t0 + 80_000);
      const s4a = generateUuidV7(t0 + 25_000);

      const plainEvents = [
        // User 1: anon1 -> auth1 full converter
        makeEvent({
          event: 'landing_viewed',
          distinct_id: anon1,
          timestamp: tsAt(0),
          properties: { $session_id: s1a },
        }),
        makeEvent({
          event: 'signup_started',
          distinct_id: anon1,
          timestamp: tsAt(30),
          properties: { $session_id: s1a },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: auth1,
          timestamp: tsAt(60),
          properties: {
            $session_id: s1b,
            $anon_distinct_id: anon1,
            $set: { plan: 'pro' },
          },
        }),
        makeEvent({
          event: 'purchase_completed',
          distinct_id: auth1,
          timestamp: tsAt(120),
          properties: { $session_id: s1b, amount: 99 },
        }),
        // User 3: anon3 -> auth3 stitched drop-off after step 2
        makeEvent({
          event: 'landing_viewed',
          distinct_id: anon3,
          timestamp: tsAt(20),
          properties: { $session_id: s3a },
        }),
        makeEvent({
          event: 'signup_started',
          distinct_id: anon3,
          timestamp: tsAt(50),
          properties: { $session_id: s3a },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: auth3,
          timestamp: tsAt(80),
          properties: { $session_id: s3b, $anon_distinct_id: anon3 },
        }),
        // User 4: anon4 stops at step 1
        makeEvent({
          event: 'landing_viewed',
          distinct_id: anon4,
          timestamp: tsAt(25),
          properties: { $session_id: s4a },
        }),
      ];

      // User 2 ingested via gzip compression to exercise FA-01 compressed transport + FA-02 merge
      const gzipEvents = [
        makeEvent({
          event: 'landing_viewed',
          distinct_id: anon2,
          timestamp: tsAt(10),
          properties: { $session_id: s2a },
        }),
        makeEvent({
          event: 'signup_started',
          distinct_id: anon2,
          timestamp: tsAt(40),
          properties: { $session_id: s2a },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: auth2,
          timestamp: tsAt(70),
          properties: {
            $session_id: s2b,
            $anon_distinct_id: anon2,
            $set: { plan: 'enterprise' },
          },
        }),
        makeEvent({
          event: 'purchase_completed',
          distinct_id: auth2,
          timestamp: tsAt(150),
          properties: { $session_id: s2b, amount: 299 },
        }),
      ];

      const { ack: ack1 } = await ingestBatch(ctx, proj, plainEvents, {
        context: 'T3-01 plain batch',
      });
      assertEqual(ack1.accepted, 8, 'T3-01 plain batch accepted');

      const { ack: ack2 } = await ingestBatch(ctx, proj, gzipEvents, {
        encoding: 'gzip',
        context: 'T3-01 gzip batch',
      });
      assertEqual(ack2.accepted, 4, 'T3-01 gzip batch accepted');

      const allEvents = [...plainEvents, ...gzipEvents];
      await waitForEventUuids(
        ctx,
        proj,
        allEvents.map((e) => e.uuid),
      );

      const p1 = await waitForPerson(
        ctx,
        proj,
        auth1,
        (p) => p.is_identified && p.distinct_ids.includes(anon1),
      );
      await waitForPerson(
        ctx,
        proj,
        auth2,
        (p) => p.is_identified && p.distinct_ids.includes(anon2),
      );
      await waitForPerson(
        ctx,
        proj,
        auth3,
        (p) => p.is_identified && p.distinct_ids.includes(anon3),
      );

      // Exact 4 unified persons (3 merged + 1 anon; never 7)
      const personsRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 });
      const personsPage = extractPersonsPage(personsRes, 'T3-01 listPersons');
      assertEqual(
        personsPage.items.length,
        4,
        '3 anonymous personas must merge into 3 identified persons leaving exact 4 total persons',
      );

      // User 1's 4 events across anon1 and auth1 must share unified person_id
      const user1EventsRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        person_id: p1.id,
        limit: 50,
      });
      const user1EventsPage = extractEventsPage(user1EventsRes, 'T3-01 user1 events');
      const user1Uuids = new Set(user1EventsPage.items.map((e) => e.uuid));
      for (const expectedEv of plainEvents.slice(0, 4)) {
        assert(
          user1Uuids.has(expectedEv.uuid),
          `Unified person ${p1.id} must include event ${expectedEv.event} (${expectedEv.uuid})`,
        );
      }
      for (const ev of user1EventsPage.items) {
        if (ev.person_id !== undefined) {
          assertEqual(ev.person_id, p1.id, 'stitched event person_id');
        }
      }

      // 3-step ordered funnel across stitched anonymous + identified sessions
      const funnelRes = await ctx.http.queryFunnels(
        proj.projectId,
        {
          steps: [
            { event: 'landing_viewed' },
            { event: 'signup_started' },
            { event: 'purchase_completed' },
          ],
          order: 'ordered',
          window_seconds: 3_600,
          date_from: isoUtcDate(2, baseMs),
          date_to: isoUtcDate(0, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(funnelRes, 200, 'T3-01 queryFunnels');
      assertLatencyUnder(funnelRes.durationMs, 300, 'T3-01 funnel latency');

      const steps = extractFunnelSteps(funnelRes.json, 'T3-01 funnel');
      const counts = steps.map((s) => s.count);
      assertMonotonicNonIncreasing(counts, 'T3-01 funnel monotonic');
      assertEqual(
        counts,
        [4, 3, 2],
        'Cross-session identity stitching must produce exact funnel [4, 3, 2]',
      );

      const step3 = steps[2];
      assertDefined(step3, 'T3-01 step 3');
      if (step3.conversionRate !== undefined) {
        let matched = false;
        for (const candidateRatio of [2 / 4, 2 / 3]) {
          try {
            assertConversionRateMatches(step3.conversionRate, candidateRatio, 1e-2, 'T3-01 step3');
            matched = true;
            break;
          } catch {
            // Try alternative ratio convention (overall vs step-over-step)
          }
        }
        assert(
          matched,
          `Step 3 conversion_rate ${step3.conversionRate} must match overall (0.50) or step-over-step (0.6667)`,
        );
      }

      // Overview matches exact 12 events & 4 unique persons
      const overviewRes = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
        date_from: isoUtcDate(2, baseMs),
        date_to: isoUtcDate(0, baseMs),
      });
      assertStatus(overviewRes, 200, 'T3-01 overview');
      assertLatencyUnder(overviewRes.durationMs, 300, 'T3-01 overview latency');
      const overviewObj = assertJsonObject(overviewRes, 'T3-01 overview');
      assertEqual(
        extractNumber(overviewObj, ['total_events', 'events_count', 'events'], 'overview.total_events'),
        12,
        'T3-01 overview total_events',
      );
      assertEqual(
        extractNumber(overviewObj, ['mau', 'unique_users', 'persons'], 'overview.mau'),
        4,
        'T3-01 overview mau',
      );
    },
  },
  {
    id: 'T3-02',
    name: '$identify persisted person properties drive server-side feature flag targeting (FA-02 + FA-01 + FA-05)',
    description:
      'Creates a person-property-targeted flag and verifies that /api/v1/flags/evaluate (with ZERO person_properties overrides in request body) flips false -> true strictly after $identify persists $set properties to SQLite.',
    tier: 3,
    featureArea: 'FA-02',
    featureAreas: ['FA-02', 'FA-01', 'FA-05'],
    projectFeatures: [4, 6, 7, 9],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'identify', 'person-properties', 'flags'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-02-persisted-props-flag');
      const flagKey = 't3_enterprise_ai';
      const expectedPayload = { model: 'pro-v2', quota: 5_000 };

      const createFlagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'Enterprise AI Flag',
          active: true,
          filters: {
            groups: [
              {
                properties: [
                  { key: 'plan', operator: 'exact', value: 'enterprise', type: 'person' },
                  { key: 'seats', operator: 'gte', value: 25, type: 'person' },
                ],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: { true: expectedPayload },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createFlagRes, [200, 201], 'T3-02 createFlag');

      const anonId = uniqueId('anon_free');
      const authId = uniqueId('auth_ent');
      const freeControlId = uniqueId('ctrl_free');
      const baseMs = Date.now();

      // Phase 1: Anonymous free user
      const evAnon = makeEvent({
        event: '$pageview',
        distinct_id: anonId,
        timestamp: recentPastIso(30, baseMs),
        properties: {
          $set: { plan: 'free', seats: 3 },
          $set_once: { initial_plan: 'free' },
        },
      });
      await ingestBatch(ctx, proj, [evAnon], { context: 'T3-02 anon seed' });
      await waitForPerson(
        ctx,
        proj,
        anonId,
        (p) => p.properties['plan'] === 'free' && p.properties['seats'] === 3,
      );

      // Evaluate WITHOUT person_properties in body -> must evaluate false
      const preEvalRes = await ctx.http.evaluateFlags(
        { distinct_id: anonId, only_evaluate_flags: [flagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(preEvalRes, 200, 'T3-02 pre-identify flag eval');
      const preEval = assertFlagEvalResponse(preEvalRes.json, 'T3-02 pre-identify');
      assertEqual(preEval.errors_while_computing_flags, false, 'pre-identify no errors');
      assertEqual(preEval.flags[flagKey], false, 'free anonymous user must evaluate false');
      assertEqual(preEval.payloads[flagKey], undefined, 'false flag must omit payload');

      // Phase 2: $identify upgrades persisted person to enterprise + 50 seats, plus control user with free plan
      const evIdentify = makeEvent({
        event: '$identify',
        distinct_id: authId,
        timestamp: recentPastIso(15, baseMs),
        properties: {
          $anon_distinct_id: anonId,
          $set: { plan: 'enterprise', seats: 50 },
          $set_once: { initial_plan: 'enterprise_ignored' },
        },
      });
      const evControl = makeEvent({
        event: '$identify',
        distinct_id: freeControlId,
        timestamp: recentPastIso(10, baseMs),
        properties: {
          $set: { plan: 'free', seats: 50 },
        },
      });
      await ingestBatch(ctx, proj, [evIdentify, evControl], { context: 'T3-02 identify & control' });

      const mergedPerson = await waitForPerson(
        ctx,
        proj,
        authId,
        (p) =>
          p.is_identified &&
          p.distinct_ids.includes(anonId) &&
          p.properties['plan'] === 'enterprise' &&
          p.properties['seats'] === 50,
      );
      await waitForPerson(
        ctx,
        proj,
        freeControlId,
        (p) => p.properties['plan'] === 'free' && p.properties['seats'] === 50,
      );

      // Verify $set_once immutability across merge
      assertEqual(
        mergedPerson.properties['initial_plan'],
        'free',
        '$set_once initial_plan must preserve earliest value across $identify merge',
      );

      // Poll flag evaluation WITHOUT person_properties for authId -> must evaluate true + payload
      const postAuthEval = await pollUntil(
        async () => {
          const res = await ctx.http.evaluateFlags(
            { distinct_id: authId, only_evaluate_flags: [flagKey] },
            { apiKey: proj.publicKey },
          );
          assertStatus(res, 200, 'T3-02 post-identify auth eval');
          return assertFlagEvalResponse(res.json, 'T3-02 post-identify auth');
        },
        (ev) => ev.flags[flagKey] === true,
        {
          signal: ctx.signal,
          description: 'persisted enterprise person properties to activate flag for authId',
          timeoutMs: 5_000,
          intervalMs: 100,
        },
      );
      assertEqual(postAuthEval.errors_while_computing_flags, false, 'post-identify no errors');
      assertEqual(postAuthEval.flags[flagKey], true, 'identified enterprise user evaluates true');
      assertEqual(postAuthEval.payloads[flagKey], expectedPayload, 'enterprise payload returned');

      // Merged anonId must ALSO resolve to the unified enterprise person without person_properties
      const postAnonRes = await ctx.http.evaluateFlags(
        { distinct_id: anonId, only_evaluate_flags: [flagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(postAnonRes, 200, 'T3-02 post-identify anon eval');
      const postAnon = assertFlagEvalResponse(postAnonRes.json, 'T3-02 post-identify anon');
      assertEqual(postAnon.flags[flagKey], true, 'merged anonId resolves unified enterprise person');
      assertEqual(postAnon.payloads[flagKey], expectedPayload, 'merged anonId receives payload');

      // Control user (plan=free, seats=50) must still evaluate false (non-vacuity check)
      const ctrlRes = await ctx.http.evaluateFlags(
        { distinct_id: freeControlId, only_evaluate_flags: [flagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(ctrlRes, 200, 'T3-02 control eval');
      const ctrlEval = assertFlagEvalResponse(ctrlRes.json, 'T3-02 control');
      assertEqual(ctrlEval.flags[flagKey], false, 'free control user must remain false');
      assertEqual(ctrlEval.payloads[flagKey], undefined, 'free control user must omit payload');
    },
  },
  {
    id: 'T3-03',
    name: 'B2B persisted group properties drive group-targeted flags & consistent org-wide rollout (FA-03 + FA-02 + FA-05)',
    description:
      'Persists organization metadata via $groupidentify and verifies group-scoped flag targeting WITHOUT group_properties overrides, plus identical multivariate rollout across multiple users in the same organization.',
    tier: 3,
    featureArea: 'FA-03',
    featureAreas: ['FA-03', 'FA-02', 'FA-05'],
    projectFeatures: [4, 7, 9],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'groups', 'b2b', 'flags', 'rollout'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-03-b2b-group-flags');
      const baseMs = Date.now();
      const alice = uniqueId('alice');
      const bob = uniqueId('bob');
      const charlie = uniqueId('charlie');

      const seedEvents = [
        makeEvent({
          event: '$groupidentify',
          distinct_id: alice,
          timestamp: recentPastIso(30, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'acme',
            $group_set: { tier: 'enterprise', seats: 50 },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: charlie,
          timestamp: recentPastIso(28, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'starter',
            $group_set: { tier: 'free', seats: 3 },
          },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: alice,
          timestamp: recentPastIso(25, baseMs),
          properties: { $set: { role: 'admin' }, $groups: { company: 'acme' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: bob,
          timestamp: recentPastIso(24, baseMs),
          properties: { $set: { role: 'member' }, $groups: { company: 'acme' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: charlie,
          timestamp: recentPastIso(22, baseMs),
          properties: { $set: { role: 'owner' }, $groups: { company: 'starter' } },
        }),
      ];

      await ingestBatch(ctx, proj, seedEvents, { context: 'T3-03 seed groups & users' });
      const acme = await waitForGroup(
        ctx,
        proj,
        'company',
        'acme',
        (g) => g.properties['tier'] === 'enterprise' && g.properties['seats'] === 50,
      );
      await waitForGroup(
        ctx,
        proj,
        'company',
        'starter',
        (g) => g.properties['tier'] === 'free',
      );
      const companyIdx = acme.group_type_index ?? 0;

      const ssoFlagKey = 't3_b2b_enterprise_sso';
      const ssoPayload = { sso: 'saml', audit_days: 365 };
      const expFlagKey = 't3_b2b_org_exp';
      const expPayloads = {
        control: { nav: 'classic' },
        variant_x: { nav: 'sidebar' },
      } as const;

      const createSsoRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: ssoFlagKey,
          name: 'B2B Enterprise SSO',
          active: true,
          filters: {
            groups: [
              {
                properties: [
                  {
                    key: 'tier',
                    operator: 'exact',
                    value: 'enterprise',
                    type: 'group',
                    group_type_index: companyIdx,
                  },
                  {
                    key: 'seats',
                    operator: 'gte',
                    value: 25,
                    type: 'group',
                    group_type_index: companyIdx,
                  },
                ],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: { true: ssoPayload },
            aggregation_group_type_index: companyIdx,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createSsoRes, [200, 201], 'T3-03 create sso flag');

      const createExpRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: expFlagKey,
          name: 'B2B Org Consistent Experiment',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'variant_x', rollout_percentage: 50 },
              ],
            },
            payloads: expPayloads,
            aggregation_group_type_index: companyIdx,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createExpRes, [200, 201], 'T3-03 create org exp flag');

      // Evaluate alice & bob with ONLY groups: { company: 'acme' } (ZERO group_properties!)
      for (const [label, userId] of [
        ['alice', alice],
        ['bob', bob],
      ] as const) {
        const res = await ctx.http.evaluateFlags(
          {
            distinct_id: userId,
            groups: { company: 'acme' },
            only_evaluate_flags: [ssoFlagKey],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `T3-03 evaluate ${label} in acme`);
        const body = assertFlagEvalResponse(res.json, `T3-03 ${label} in acme`);
        assertEqual(body.errors_while_computing_flags, false, `${label} no flag errors`);
        assertEqual(body.flags[ssoFlagKey], true, `${label} in acme receives enterprise SSO flag`);
        assertEqual(body.payloads[ssoFlagKey], ssoPayload, `${label} receives SSO payload`);
      }

      // Charlie in starter org (ZERO group_properties) must evaluate false
      const charlieRes = await ctx.http.evaluateFlags(
        {
          distinct_id: charlie,
          groups: { company: 'starter' },
          only_evaluate_flags: [ssoFlagKey],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(charlieRes, 200, 'T3-03 evaluate charlie in starter');
      const charlieBody = assertFlagEvalResponse(charlieRes.json, 'T3-03 charlie');
      assertEqual(charlieBody.flags[ssoFlagKey], false, 'starter org must evaluate false');
      assertEqual(charlieBody.payloads[ssoFlagKey], undefined, 'starter org omits payload');

      // Alice WITHOUT groups context must evaluate false (never leak org flag)
      const noGroupRes = await ctx.http.evaluateFlags(
        { distinct_id: alice, only_evaluate_flags: [ssoFlagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(noGroupRes, 200, 'T3-03 evaluate alice without groups');
      const noGroupBody = assertFlagEvalResponse(noGroupRes.json, 'T3-03 no groups');
      assertEqual(noGroupBody.flags[ssoFlagKey], false, 'missing groups must evaluate false');

      // Consistent org-level bucketing: 6 distinct users in company:acme MUST get exact same variant
      const acmeMembers = Array.from({ length: 6 }, (_, i) => `acme_u_${i}`);
      const acmeResults = await mapConcurrent(acmeMembers, 6, async (memberId) => {
        const res = await ctx.http.evaluateFlags(
          {
            distinct_id: memberId,
            groups: { company: 'acme' },
            only_evaluate_flags: [expFlagKey],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `T3-03 org exp ${memberId}`);
        return assertFlagEvalResponse(res.json, `T3-03 org exp ${memberId}`);
      });

      const firstVariant = acmeResults[0]?.flags[expFlagKey];
      assert(
        firstVariant === 'control' || firstVariant === 'variant_x',
        `Expected 'control' or 'variant_x' for acme, got ${String(firstVariant)}`,
      );
      const expectedOrgPayload =
        firstVariant === 'control' ? expPayloads.control : expPayloads.variant_x;
      for (let i = 0; i < acmeResults.length; i++) {
        const r = acmeResults[i];
        assertDefined(r, `acmeResults[${i}]`);
        assertEqual(
          r.flags[expFlagKey],
          firstVariant,
          `All users in company:acme must receive identical variant (user ${i})`,
        );
        assertEqual(
          r.payloads[expFlagKey],
          expectedOrgPayload,
          `All users in company:acme must receive matching payload (user ${i})`,
        );
      }

      // Cross-org non-degeneracy: 20 distinct companies must produce BOTH variants
      const orgKeys = Array.from({ length: 20 }, (_, i) => `org_${String(i).padStart(2, '0')}`);
      const seenVariants = new Set<string>();
      await mapConcurrent(orgKeys, 8, async (orgKey) => {
        const res = await ctx.http.evaluateFlags(
          {
            distinct_id: alice,
            groups: { company: orgKey },
            only_evaluate_flags: [expFlagKey],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `T3-03 cross-org ${orgKey}`);
        const body = assertFlagEvalResponse(res.json, `T3-03 cross-org ${orgKey}`);
        const variant = body.flags[expFlagKey];
        assert(
          variant === 'control' || variant === 'variant_x',
          `Expected valid variant for ${orgKey}, got ${String(variant)}`,
        );
        seenVariants.add(variant);
      });
      assert(
        seenVariants.has('control') && seenVariants.has('variant_x'),
        `Expected both 'control' and 'variant_x' across 20 orgs, saw [${[...seenVariants].join(', ')}]`,
      );
    },
  },
  {
    id: 'T3-04',
    name: 'B2B group events segmented by dynamic cohort across Trends & Explorer (FA-03 + FA-04)',
    description:
      'Seeds 3 B2B organizations and 11 feature_exported events, creates a dynamic Enterprise cohort, and verifies cohort-filtered Trends (7 vs 11) and Events Explorer strictly exclude free_co under 300 ms.',
    tier: 3,
    featureArea: 'FA-03',
    featureAreas: ['FA-03', 'FA-04'],
    projectFeatures: [7, 8, 12],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'groups', 'cohorts', 'trends', 'explorer'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-04-b2b-cohort-analytics');
      const baseMs = Date.now();
      const d2 = isoUtcDate(2, baseMs);
      const d1 = isoUtcDate(1, baseMs);
      const d0 = isoUtcDate(0, baseMs);

      const events = [
        // 3 B2B organizations via $groupidentify
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'ent_u1',
          timestamp: utcNoonIso(1, 0, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'acme_ent',
            $group_set: { plan: 'enterprise', seats: 100 },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'ent_u3',
          timestamp: utcNoonIso(1, 1, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'stark_ent',
            $group_set: { plan: 'enterprise', seats: 80 },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'free_u1',
          timestamp: utcNoonIso(1, 2, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'free_co',
            $group_set: { plan: 'free', seats: 2 },
          },
        }),
        // 5 identified users carrying plan & company_key
        makeEvent({
          event: '$identify',
          distinct_id: 'ent_u1',
          timestamp: utcNoonIso(1, 10, baseMs),
          properties: { $set: { plan: 'enterprise', company_key: 'acme_ent' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: 'ent_u2',
          timestamp: utcNoonIso(1, 11, baseMs),
          properties: { $set: { plan: 'enterprise', company_key: 'acme_ent' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: 'ent_u3',
          timestamp: utcNoonIso(1, 12, baseMs),
          properties: { $set: { plan: 'enterprise', company_key: 'stark_ent' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: 'free_u1',
          timestamp: utcNoonIso(1, 13, baseMs),
          properties: { $set: { plan: 'free', company_key: 'free_co' } },
        }),
        makeEvent({
          event: '$identify',
          distinct_id: 'free_u2',
          timestamp: utcNoonIso(1, 14, baseMs),
          properties: { $set: { plan: 'free', company_key: 'free_co' } },
        }),
        // 11 feature_exported events: acme_ent=5, stark_ent=2 (enterprise=7), free_co=4
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u1',
          timestamp: utcNoonIso(1, 20, baseMs),
          properties: { $groups: { company: 'acme_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u1',
          timestamp: utcNoonIso(1, 21, baseMs),
          properties: { $groups: { company: 'acme_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u1',
          timestamp: utcNoonIso(1, 22, baseMs),
          properties: { $groups: { company: 'acme_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u2',
          timestamp: utcNoonIso(1, 23, baseMs),
          properties: { $groups: { company: 'acme_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u2',
          timestamp: utcNoonIso(1, 24, baseMs),
          properties: { $groups: { company: 'acme_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u3',
          timestamp: utcNoonIso(1, 25, baseMs),
          properties: { $groups: { company: 'stark_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'ent_u3',
          timestamp: utcNoonIso(1, 26, baseMs),
          properties: { $groups: { company: 'stark_ent' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'free_u1',
          timestamp: utcNoonIso(1, 27, baseMs),
          properties: { $groups: { company: 'free_co' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'free_u1',
          timestamp: utcNoonIso(1, 28, baseMs),
          properties: { $groups: { company: 'free_co' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'free_u2',
          timestamp: utcNoonIso(1, 29, baseMs),
          properties: { $groups: { company: 'free_co' } },
        }),
        makeEvent({
          event: 'feature_exported',
          distinct_id: 'free_u2',
          timestamp: utcNoonIso(1, 30, baseMs),
          properties: { $groups: { company: 'free_co' } },
        }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T3-04 seed' });
      await waitForEventUuids(
        ctx,
        proj,
        events.map((e) => e.uuid),
      );
      for (const uid of ['ent_u1', 'ent_u2', 'ent_u3', 'free_u1', 'free_u2'] as const) {
        await waitForPerson(ctx, proj, uid, (p) => typeof p.properties['plan'] === 'string');
      }
      await waitForGroup(ctx, proj, 'company', 'acme_ent', (g) => g.properties['seats'] === 100);
      await waitForGroup(ctx, proj, 'company', 'stark_ent', (g) => g.properties['seats'] === 80);
      await waitForGroup(ctx, proj, 'company', 'free_co', (g) => g.properties['seats'] === 2);

      // Groups Explorer returns exact 3 companies
      const groupsRes = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 50 });
      const groupsPage = extractGroupsPage(groupsRes, 'T3-04 listGroups');
      assertEqual(groupsPage.items.length, 3, 'exact 3 B2B organizations');
      const byKey = new Map(groupsPage.items.map((g) => [g.group_key, g]));
      assertEqual(byKey.get('acme_ent')?.properties['plan'], 'enterprise', 'acme_ent plan');
      assertEqual(byKey.get('stark_ent')?.properties['seats'], 80, 'stark_ent seats');
      assertEqual(byKey.get('free_co')?.properties['plan'], 'free', 'free_co plan');

      // Create dynamic cohort matching plan=enterprise
      const cohortCreateRes = await ctx.http.createCohort(
        proj.projectId,
        {
          name: 'Enterprise Accounts',
          is_static: false,
          filters: {
            properties: [{ key: 'plan', operator: 'exact', value: 'enterprise' }],
          },
        },
        proj.adminAuth,
      );
      const dynCohort = extractCohort(cohortCreateRes, 'T3-04 createCohort');
      const cohortsListRes = await ctx.http.listCohorts(proj.projectId, proj.adminAuth);
      const cohortsList = extractCohortsList(cohortsListRes, 'T3-04 listCohorts');
      const listedCohort = cohortsList.find((c) => c.id === dynCohort.id);
      assertDefined(listedCohort, 'Dynamic cohort must appear in GET /cohorts');
      if (listedCohort.count !== undefined) {
        assertEqual(listedCohort.count, 3, 'Enterprise cohort member count');
      }

      // Unfiltered Trends on d1 === 11
      const unfilteredTrendsRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
        event: 'feature_exported',
        interval: 'day',
        date_from: d2,
        date_to: d0,
      });
      assertStatus(unfilteredTrendsRes, 200, 'T3-04 unfiltered trends');
      assertLatencyUnder(unfilteredTrendsRes.durationMs, 300, 'T3-04 unfiltered trends latency');
      const unfilteredSeries = extractDailyTrendSeries(
        assertJsonObject(unfilteredTrendsRes, 'T3-04 unfiltered trends'),
        'T3-04 unfiltered trends',
      );
      const unfilteredD1 = unfilteredSeries.find((pt) => pt.date === d1);
      assertDefined(unfilteredD1, `Unfiltered trends must contain bucket ${d1}`);
      assertEqual(unfilteredD1.count, 11, 'Unfiltered feature_exported count on d1 === 11');

      // Cohort-filtered Trends on d1 === 7 (excludes 4 free_co events)
      const filteredTrendsRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
        event: 'feature_exported',
        interval: 'day',
        date_from: d2,
        date_to: d0,
        cohort_id: dynCohort.id,
      });
      assertStatus(filteredTrendsRes, 200, 'T3-04 cohort-filtered trends');
      assertLatencyUnder(filteredTrendsRes.durationMs, 300, 'T3-04 cohort trends latency');
      const filteredSeries = extractDailyTrendSeries(
        assertJsonObject(filteredTrendsRes, 'T3-04 cohort trends'),
        'T3-04 cohort trends',
      );
      const filteredD1 = filteredSeries.find((pt) => pt.date === d1);
      assertDefined(filteredD1, `Cohort-filtered trends must contain bucket ${d1}`);
      assertEqual(filteredD1.count, 7, 'Cohort-filtered feature_exported count on d1 === 7');

      // Unfiltered Events Explorer tallies exact per-org counts
      const allEvRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        event: 'feature_exported',
        limit: 50,
      });
      assertLatencyUnder(allEvRes.durationMs, 300, 'T3-04 unfiltered events explorer latency');
      const allEvPage = extractEventsPage(allEvRes, 'T3-04 unfiltered events');
      assertEqual(allEvPage.items.length, 11, '11 total feature_exported events');
      const orgTallies = new Map<string, number>();
      for (const ev of allEvPage.items) {
        const company = ev.groups?.['company'];
        assertDefined(company, `Event ${ev.uuid} must carry $groups.company`);
        orgTallies.set(company, (orgTallies.get(company) ?? 0) + 1);
      }
      assertEqual(orgTallies.get('acme_ent'), 5, 'acme_ent event tally');
      assertEqual(orgTallies.get('stark_ent'), 2, 'stark_ent event tally');
      assertEqual(orgTallies.get('free_co'), 4, 'free_co event tally');

      // Cohort-filtered Events Explorer returns strictly the 7 enterprise events
      const cohortEvRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        event: 'feature_exported',
        cohort_id: dynCohort.id,
        limit: 50,
      });
      assertLatencyUnder(cohortEvRes.durationMs, 300, 'T3-04 cohort events explorer latency');
      const cohortEvPage = extractEventsPage(cohortEvRes, 'T3-04 cohort events');
      assertEqual(cohortEvPage.items.length, 7, 'Cohort-filtered explorer must return exact 7 events');
      for (const ev of cohortEvPage.items) {
        const company = ev.groups?.['company'];
        assert(
          company === 'acme_ent' || company === 'stark_ent',
          `Cohort-filtered event must belong to enterprise org, got "${String(company)}"`,
        );
      }
    },
  },
  {
    id: 'T3-05',
    name: 'Product Analytics (Overview & Trends) <-> Read-Only SQL Console exact parity (FA-04 + FA-10)',
    description:
      'Queries one multi-day dataset via Analytics Overview/Trends and Read-Only SQL Console (events_v), asserting bit-for-bit parity on total_events (12), DAU (3), MAU (4), top_events, and daily trend buckets.',
    tier: 3,
    featureArea: 'FA-04',
    featureAreas: ['FA-04', 'FA-10'],
    projectFeatures: [8, 12, 17],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'analytics', 'sql-console', 'parity'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-05-analytics-sql-parity');
      const baseMs = Date.now();
      const d2 = isoUtcDate(2, baseMs);
      const d1 = isoUtcDate(1, baseMs);
      const d0 = isoUtcDate(0, baseMs);

      const evAct = uniqueId('t305_act');
      const evBuy = uniqueId('t305_buy');
      const u1 = uniqueId('u1');
      const u2 = uniqueId('u2');
      const u3 = uniqueId('u3');
      const u4 = uniqueId('u4');
      const s1 = generateUuidV7(baseMs);
      const s2 = generateUuidV7(baseMs + 1);
      const s3 = generateUuidV7(baseMs + 2);
      const s4 = generateUuidV7(baseMs + 3);

      const events = [
        // d2: u2 x2 evAct (2 events, 1 actor)
        makeEvent({ event: evAct, distinct_id: u2, timestamp: utcNoonIso(2, 0, baseMs) }),
        makeEvent({ event: evAct, distinct_id: u2, timestamp: utcNoonIso(2, 10, baseMs) }),
        // d1: u1 x2 evAct, u4 x1 evAct (3 events, 2 actors)
        makeEvent({ event: evAct, distinct_id: u1, timestamp: utcNoonIso(1, 0, baseMs) }),
        makeEvent({ event: evAct, distinct_id: u1, timestamp: utcNoonIso(1, 10, baseMs) }),
        makeEvent({ event: evAct, distinct_id: u4, timestamp: utcNoonIso(1, 20, baseMs) }),
        // d0: 7 events, 3 DAU (u1, u2, u3), 5 evAct + 2 evBuy
        makeEvent({
          event: evAct,
          distinct_id: u1,
          timestamp: recentPastIso(50, baseMs),
          properties: { $session_id: s1 },
        }),
        makeEvent({
          event: evAct,
          distinct_id: u1,
          timestamp: recentPastIso(45, baseMs),
          properties: { $session_id: s1 },
        }),
        makeEvent({
          event: evBuy,
          distinct_id: u1,
          timestamp: recentPastIso(40, baseMs),
          properties: { $session_id: s1, amount: 100 },
        }),
        makeEvent({
          event: evAct,
          distinct_id: u1,
          timestamp: recentPastIso(30, baseMs),
          properties: { $session_id: s2 },
        }),
        makeEvent({
          event: evAct,
          distinct_id: u2,
          timestamp: recentPastIso(25, baseMs),
          properties: { $session_id: s3 },
        }),
        makeEvent({
          event: evBuy,
          distinct_id: u2,
          timestamp: recentPastIso(20, baseMs),
          properties: { $session_id: s3, amount: 50 },
        }),
        makeEvent({
          event: evAct,
          distinct_id: u3,
          timestamp: recentPastIso(10, baseMs),
          properties: { $session_id: s4 },
        }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T3-05 seed' });
      await waitForEventUuids(
        ctx,
        proj,
        events.map((e) => e.uuid),
      );

      // 1. Analytics Overview (< 300 ms)
      const overviewRes = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
        date_from: d2,
        date_to: d0,
      });
      assertStatus(overviewRes, 200, 'T3-05 overview');
      assertLatencyUnder(overviewRes.durationMs, 300, 'T3-05 overview latency');
      const overviewObj = assertJsonObject(overviewRes, 'T3-05 overview');
      const apiDau = extractNumber(overviewObj, ['dau'], 'overview.dau');
      const apiWau = extractNumber(overviewObj, ['wau'], 'overview.wau');
      const apiMau = extractNumber(overviewObj, ['mau'], 'overview.mau');
      const apiTotal = extractNumber(
        overviewObj,
        ['total_events', 'events_count', 'events'],
        'overview.total_events',
      );
      assertEqual(apiDau, 3, 'Overview DAU === 3');
      assertEqual(apiWau, 4, 'Overview WAU === 4');
      assertEqual(apiMau, 4, 'Overview MAU === 4');
      assertEqual(apiTotal, 12, 'Overview total_events === 12');

      const topEventsRaw = extractArray(overviewObj, ['top_events'], 'overview.top_events');
      const topEventsParsed = topEventsRaw.map((item, idx) => {
        const rec = asRecord(item, `top_events[${idx}]`);
        return {
          name: extractString(rec, ['event', 'event_name', 'name'], `top_events[${idx}].name`),
          count: extractNumber(rec, ['count', 'total'], `top_events[${idx}].count`),
        };
      });
      assert(topEventsParsed.length >= 2, 'top_events must include both seeded event names');
      assertEqual(topEventsParsed[0]?.name, evAct, 'top event #1 is evAct');
      assertEqual(topEventsParsed[0]?.count, 10, 'top event #1 count === 10');
      assertEqual(topEventsParsed[1]?.name, evBuy, 'top event #2 is evBuy');
      assertEqual(topEventsParsed[1]?.count, 2, 'top event #2 count === 2');

      // 2. Analytics Daily Trends (< 300 ms)
      const trendsRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
        event: evAct,
        interval: 'day',
        date_from: d2,
        date_to: d0,
      });
      assertStatus(trendsRes, 200, 'T3-05 trends');
      assertLatencyUnder(trendsRes.durationMs, 300, 'T3-05 trends latency');
      const trendsSeries = extractDailyTrendSeries(
        assertJsonObject(trendsRes, 'T3-05 trends'),
        'T3-05 trends',
      );
      const trendsByDay = new Map(trendsSeries.map((pt) => [pt.date, pt.count]));
      assertEqual(trendsByDay.get(d2), 2, `Trends ${d2} === 2`);
      assertEqual(trendsByDay.get(d1), 3, `Trends ${d1} === 3`);
      assertEqual(trendsByDay.get(d0), 5, `Trends ${d0} === 5`);

      // 3. Read-Only SQL Console exact parity on events_v
      const { utcDateExpr } = await detectEventsViewColumns(ctx, proj);

      const overallSqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'SELECT COUNT(*) AS total_events, COUNT(DISTINCT person_id) AS unique_persons FROM events_v',
        },
        proj.adminAuth,
      );
      const overallSql = assertSqlQueryResponse(overallSqlRes, 'T3-05 SQL overall parity');
      assertEqual(overallSql.rows.length, 1, 'overall SQL returns 1 row');
      const sqlTotal = Number(
        getSqlCell(overallSql.columns, overallSql.rows[0], 'total_events', 'overall.total_events'),
      );
      const sqlPersons = Number(
        getSqlCell(
          overallSql.columns,
          overallSql.rows[0],
          'unique_persons',
          'overall.unique_persons',
        ),
      );
      assertEqual(sqlTotal, apiTotal, 'SQL total_events must equal Overview total_events (12)');
      assertEqual(sqlPersons, apiMau, 'SQL unique_persons must equal Overview MAU (4)');

      const dauSqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `SELECT COUNT(DISTINCT person_id) AS sql_dau FROM events_v WHERE ${utcDateExpr} = ?`,
          params: [d0],
        },
        proj.adminAuth,
      );
      const dauSql = assertSqlQueryResponse(dauSqlRes, 'T3-05 SQL DAU parity');
      const sqlDau = Number(getSqlCell(dauSql.columns, dauSql.rows[0], 'sql_dau', 'dau.sql_dau'));
      assertEqual(sqlDau, apiDau, 'SQL today DAU must equal Overview DAU (3)');

      const dailySqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `SELECT ${utcDateExpr} AS day, COUNT(*) AS cnt, COUNT(DISTINCT person_id) AS actors FROM events_v WHERE event_name = ? GROUP BY day ORDER BY day ASC`,
          params: [evAct],
        },
        proj.adminAuth,
      );
      const dailySql = assertSqlQueryResponse(dailySqlRes, 'T3-05 SQL daily parity');
      assertEqual(dailySql.rows.length, 3, 'SQL daily trends must return 3 days');
      const expectedDays = [
        [d2, 2, 1],
        [d1, 3, 2],
        [d0, 5, 3],
      ] as const;
      for (let i = 0; i < expectedDays.length; i++) {
        const exp = expectedDays[i];
        const row = dailySql.rows[i];
        assertDefined(exp, `expectedDays[${i}]`);
        assertDefined(row, `dailySql.rows[${i}]`);
        const day = String(getSqlCell(dailySql.columns, row, 'day', `daily[${i}].day`));
        const cnt = Number(getSqlCell(dailySql.columns, row, 'cnt', `daily[${i}].cnt`));
        const actors = Number(getSqlCell(dailySql.columns, row, 'actors', `daily[${i}].actors`));
        assertEqual(day, exp[0], `SQL day[${i}]`);
        assertEqual(cnt, exp[1], `SQL cnt[${i}] matches expected`);
        assertEqual(cnt, trendsByDay.get(day), `SQL cnt[${i}] matches Trends API`);
        assertEqual(actors, exp[2], `SQL actors[${i}]`);
      }

      const topSqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'SELECT event_name, COUNT(*) AS cnt FROM events_v GROUP BY event_name ORDER BY cnt DESC, event_name ASC',
        },
        proj.adminAuth,
      );
      const topSql = assertSqlQueryResponse(topSqlRes, 'T3-05 SQL top events parity');
      assertEqual(topSql.rows.length, 2, 'SQL top_events must return exact 2 event names');
      assertEqual(
        String(getSqlCell(topSql.columns, topSql.rows[0], 'event_name', 'top[0].name')),
        evAct,
        'SQL top[0] event_name',
      );
      assertEqual(
        Number(getSqlCell(topSql.columns, topSql.rows[0], 'cnt', 'top[0].cnt')),
        10,
        'SQL top[0] count',
      );
      assertEqual(
        String(getSqlCell(topSql.columns, topSql.rows[1], 'event_name', 'top[1].name')),
        evBuy,
        'SQL top[1] event_name',
      );
      assertEqual(
        Number(getSqlCell(topSql.columns, topSql.rows[1], 'cnt', 'top[1].cnt')),
        2,
        'SQL top[1] count',
      );
    },
  },
];
