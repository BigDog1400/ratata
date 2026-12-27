import {
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertJsonShape,
  assertLatencyUnder,
  assertMonotonicNonIncreasing,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractCohort,
  extractCohortsList,
  extractNumber,
  extractOptionalNumber,
  extractPersonDetail,
  extractString,
  generateUuidV7,
  getSqlCell,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  pollUntil,
  recentPastIso,
  utcNoonIso,
  utcNoonMs,
  waitForEventUuids,
  waitForGroup,
  waitForPerson,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

interface OrgSpec {
  readonly key: string;
  readonly name: string;
  readonly plan: string;
  readonly seats: number;
  readonly arrUsd: number;
  readonly mrrUsd: number;
}

const ORGS: readonly OrgSpec[] = [
  { key: 'acme', name: 'Acme Corp', plan: 'enterprise', seats: 120, arrUsd: 48_000, mrrUsd: 400 },
  { key: 'globex', name: 'Globex Inc', plan: 'pro', seats: 40, arrUsd: 14_400, mrrUsd: 150 },
  { key: 'initech', name: 'Initech LLC', plan: 'free', seats: 5, arrUsd: 0, mrrUsd: 50 },
];

function extractBucketCounts(
  rawList: readonly unknown[],
  keyFields: readonly string[],
  countFields: readonly string[],
  context: string,
): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < rawList.length; i++) {
    const rec = asRecord(rawList[i], `${context}[${i}]`);
    const key = extractString(rec, keyFields, `${context}[${i}].key`);
    const count = extractNumber(rec, countFields, `${context}[${i}].count`);
    map.set(key, (map.get(key) ?? 0) + count);
  }
  return map;
}

function extractDailyTrendCounts(
  body: Record<string, unknown>,
  context: string,
): Map<string, number> {
  const candidates = extractArray(body, ['series', 'data', 'points', 'buckets', 'results'], context);
  const out = new Map<string, number>();
  const first = candidates[0];
  if (
    first !== undefined &&
    typeof first === 'object' &&
    first !== null &&
    !Array.isArray(first) &&
    Array.isArray((first as Record<string, unknown>)['data']) &&
    Array.isArray((first as Record<string, unknown>)['labels'])
  ) {
    const seriesObj = first as Record<string, unknown>;
    const dataArr = seriesObj['data'] as readonly unknown[];
    const labelsArr = seriesObj['labels'] as readonly unknown[];
    assertEqual(dataArr.length, labelsArr.length, `${context} data/labels length`);
    for (let i = 0; i < dataArr.length; i++) {
      const val = dataArr[i];
      assert(typeof val === 'number' && Number.isFinite(val), `${context}.data[${i}] finite`);
      out.set(String(labelsArr[i] ?? '').slice(0, 10), val);
    }
    return out;
  }

  for (let i = 0; i < candidates.length; i++) {
    const rec = asRecord(candidates[i], `${context}[${i}]`);
    const date = extractString(
      rec,
      ['date', 'day', 'bucket', 'period', 'timestamp', 'label'],
      `${context}[${i}].date`,
    ).slice(0, 10);
    const count = extractNumber(rec, ['count', 'value', 'total', 'events'], `${context}[${i}].count`);
    out.set(date, count);
  }
  return out;
}

function extractRetentionRows(
  body: Record<string, unknown>,
  context: string,
): readonly { readonly cohortDate: string; readonly counts: readonly number[] }[] {
  const rows = extractArray(body, ['cohorts', 'rows', 'matrix', 'results', 'data'], context);
  return rows.map((item, idx) => {
    const rec = asRecord(item, `${context}[${idx}]`);
    const cohortDate = extractString(
      rec,
      ['date', 'cohort_date', 'cohort', 'label', 'period_start'],
      `${context}[${idx}].date`,
    ).slice(0, 10);
    const rawValues = extractArray(
      rec,
      ['values', 'counts', 'periods', 'retention'],
      `${context}[${idx}].values`,
    );
    const counts = rawValues.map((cell, cIdx) => {
      if (typeof cell === 'number' && Number.isFinite(cell)) {
        return cell;
      }
      const cellObj = asRecord(cell, `${context}[${idx}].values[${cIdx}]`);
      return extractNumber(
        cellObj,
        ['count', 'users', 'persons', 'value'],
        `${context}[${idx}][${cIdx}]`,
      );
    });
    return { cohortDate, counts };
  });
}

export const t401SaasLifecycleTest: E2ETestCase = {
  id: 'T4-01',
  name: 'B2B SaaS multi-tenant full analytics lifecycle, offline burst dedup & SQL parity',
  description:
    'Simulates 3 B2B organizations and 30 users over 8 days across gzip/zstd bursts, idempotent retries, +2h clock skew, $identify merges, group-targeted flags, dynamic cohorts, all 5 analytics endpoints (< 300 ms), and exact Read-Only SQL parity.',
  tier: 4,
  featureArea: 'FA-04',
  featureAreas: ['FA-04', 'FA-01', 'FA-02', 'FA-03', 'FA-05', 'FA-10'],
  projectFeatures: [4, 5, 6, 7, 8, 9, 12, 17],
  requirements: { requiresServer: true },
  timeoutMs: 60_000,
  tags: [
    'tier4',
    'saas',
    'multi-tenant',
    'b2b',
    'analytics',
    'funnel',
    'retention',
    'cohort',
    'sql',
    'flags',
    'compression',
    'dedup',
  ],
  async run(ctx) {
    const proj = await bootstrapProject(ctx, 't4-01-saas');
    const baseMs = Date.now();
    const sessionIds: string[] = [];

    // Phase 1: Group setup + 30 anonymous visitors on D0 (8 days ago) sent with gzip
    const phase1Events: BuiltEvent[] = [];
    for (const org of ORGS) {
      phase1Events.push(
        makeEvent({
          event: '$groupidentify',
          distinct_id: `group_setup_${org.key}`,
          timestamp: utcNoonIso(8, 0, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: org.key,
            $group_set: {
              name: org.name,
              plan: org.plan,
              seats: org.seats,
              arr_usd: org.arrUsd,
            },
          },
        }),
      );
    }

    for (let u = 0; u < 30; u++) {
      const anonId = `anon_saas_${u}`;
      const sessId = generateUuidV7(utcNoonMs(8, u, baseMs));
      sessionIds.push(sessId);

      const channelProps =
        u < 15
          ? {
              channel: 'google',
              utm_source: 'google',
              utm_medium: 'cpc',
              $referrer: 'https://www.google.com/search?q=b2b+analytics',
              $referring_domain: 'www.google.com',
              $pathname: '/pricing',
              $current_url: 'https://saas.ratata.test/pricing?utm_source=google',
            }
          : u < 25
            ? {
                channel: 'newsletter',
                utm_source: 'newsletter',
                utm_medium: 'email',
                $referrer: 'https://digest.example/issue-42',
                $referring_domain: 'digest.example',
                $pathname: '/features',
                $current_url: 'https://saas.ratata.test/features?utm_source=newsletter',
              }
            : {
                channel: 'organic',
                utm_source: 'organic',
                utm_medium: 'direct',
                $referrer: 'https://docs.ratata.test/guide',
                $referring_domain: 'docs.ratata.test',
                $pathname: '/docs',
                $current_url: 'https://saas.ratata.test/docs?utm_source=organic',
              };

      phase1Events.push(
        makeEvent({
          event: '$pageview',
          distinct_id: anonId,
          timestamp: utcNoonIso(8, u, baseMs),
          properties: {
            $session_id: sessId,
            utm_source: channelProps.utm_source,
            utm_medium: channelProps.utm_medium,
            $referrer: channelProps.$referrer,
            $referring_domain: channelProps.$referring_domain,
            $pathname: channelProps.$pathname,
            $current_url: channelProps.$current_url,
            $set_once: { initial_channel: channelProps.channel },
          },
        }),
        makeEvent({
          event: 'landing',
          distinct_id: anonId,
          timestamp: utcNoonIso(8, u + 10, baseMs),
          properties: { $session_id: sessId },
        }),
      );
    }

    const { ack: p1Ack } = await ingestBatch(ctx, proj, phase1Events, {
      encoding: 'gzip',
      context: 'T4-01 phase1 gzip batch',
    });
    assertEqual(p1Ack.accepted, phase1Events.length, 'Phase 1 accepted exact 63 events');
    assertEqual(p1Ack.deduplicated, 0, 'Phase 1 zero deduplicated');

    const lastPhase1 = phase1Events[phase1Events.length - 1];
    assertDefined(lastPhase1, 'lastPhase1');
    await waitForEventUuids(ctx, proj, [lastPhase1.uuid], { distinct_id: lastPhase1.distinct_id });
    for (const org of ORGS) {
      await waitForGroup(ctx, proj, 'company', org.key, (g) => g.properties['plan'] === org.plan);
    }

    // Phase 2: $identify + 5-step activation funnel Steps 2..5 sent with zstd
    const phase2Events: BuiltEvent[] = [];
    for (let u = 0; u < 30; u++) {
      const org = ORGS[Math.floor(u / 10)];
      assertDefined(org, `ORGS for u=${u}`);
      const orgIdx = u % 10;
      const anonId = `anon_saas_${u}`;
      const authId = `user_saas_${u}`;
      const sessId = sessionIds[u];
      assertDefined(sessId, `sessionIds[${u}]`);

      if (orgIdx < 8) {
        phase2Events.push(
          makeEvent({
            event: '$identify',
            distinct_id: authId,
            timestamp: utcNoonIso(8, u + 30, baseMs),
            properties: {
              $session_id: sessId,
              $anon_distinct_id: anonId,
              $set: {
                email: `${authId}@${org.key}.test`,
                plan: org.plan,
                org: org.key,
              },
              $set_once: { initial_channel: 'must_not_overwrite' },
            },
          }),
          makeEvent({
            event: 'signup',
            distinct_id: authId,
            timestamp: utcNoonIso(8, u + 60, baseMs),
            properties: {
              $session_id: sessId,
              $groups: { company: org.key },
            },
          }),
        );
      }
      if (orgIdx < 6) {
        phase2Events.push(
          makeEvent({
            event: 'workspace_created',
            distinct_id: authId,
            timestamp: utcNoonIso(8, u + 120, baseMs),
            properties: { $session_id: sessId, $groups: { company: org.key } },
          }),
        );
      }
      if (orgIdx < 4) {
        phase2Events.push(
          makeEvent({
            event: 'invited_teammate',
            distinct_id: authId,
            timestamp: utcNoonIso(8, u + 180, baseMs),
            properties: { $session_id: sessId, $groups: { company: org.key } },
          }),
        );
      }
      if (orgIdx < 2) {
        phase2Events.push(
          makeEvent({
            event: 'upgraded',
            distinct_id: authId,
            timestamp: utcNoonIso(8, u + 240, baseMs),
            properties: {
              $session_id: sessId,
              $groups: { company: org.key },
              mrr_usd: org.mrrUsd,
            },
          }),
        );
      }
    }

    assertEqual(phase2Events.length, 84, 'Phase 2 exact 84 activation events');
    const { ack: p2Ack } = await ingestBatch(ctx, proj, phase2Events, {
      encoding: 'zstd',
      context: 'T4-01 phase2 zstd batch',
    });
    assertEqual(p2Ack.accepted, 84, 'Phase 2 accepted 84');

    // Phase 3: 7-Day Daily Trends & D1..D7 Retention (75 feature_used events)
    const retentionThresholds: readonly (readonly [number, number])[] = [
      [7, 6], // D1: 18
      [6, 5], // D2: 15
      [5, 4], // D3: 12
      [4, 3], // D4: 9
      [3, 3], // D5: 9
      [2, 2], // D6: 6
      [1, 2], // D7: 6
    ];
    const phase3Events: BuiltEvent[] = [];
    for (const [daysAgo, maxOrgIdx] of retentionThresholds) {
      for (let u = 0; u < 30; u++) {
        const orgIdx = u % 10;
        if (orgIdx < maxOrgIdx) {
          const org = ORGS[Math.floor(u / 10)];
          assertDefined(org, `ORGS for u=${u}`);
          phase3Events.push(
            makeEvent({
              event: 'feature_used',
              distinct_id: `user_saas_${u}`,
              timestamp: utcNoonIso(daysAgo, u, baseMs),
              properties: { $groups: { company: org.key } },
            }),
          );
        }
      }
    }
    assertEqual(phase3Events.length, 75, 'Phase 3 exact 75 feature_used events');
    const { ack: p3Ack } = await ingestBatch(ctx, proj, phase3Events, {
      context: 'T4-01 phase3 retention batch',
    });
    assertEqual(p3Ack.accepted, 75, 'Phase 3 accepted 75');

    // Phase 4: Today's active DAU (3 upgraded users) + Duplicate Offline Retry + Skewed Client Clock (+2h)
    const todayUsers = ['user_saas_0', 'user_saas_10', 'user_saas_20'] as const;
    const todayBatch = todayUsers.map((uid, idx) =>
      makeEvent({
        event: 'dashboard_opened',
        distinct_id: uid,
        timestamp: recentPastIso(30 - idx, baseMs),
        properties: { $groups: { company: ORGS[idx]?.key ?? 'acme' } },
      }),
    );

    const { ack: p4First } = await ingestBatch(ctx, proj, todayBatch, {
      encoding: 'gzip',
      context: 'T4-01 today gzip batch',
    });
    assertEqual(p4First.accepted, 3, 'Today batch accepted 3');
    assertEqual(p4First.deduplicated, 0, 'Today batch deduplicated 0');

    // Exact idempotent offline retry -> 0 accepted, 3 deduplicated
    const { ack: p4Retry } = await ingestBatch(ctx, proj, todayBatch, {
      encoding: 'gzip',
      context: 'T4-01 today duplicate offline retry',
    });
    assertEqual(p4Retry.accepted, 0, 'Duplicate retry accepted 0');
    assertEqual(p4Retry.deduplicated, 3, 'Duplicate retry deduplicated 3');

    // Skewed client clock (+2 hours fast) via zstd
    const skewNowMs = Date.now();
    const skewMs = 7_200_000;
    const expectedCorrectedMs = skewNowMs - 20_000;
    const skewedEvent = makeEvent({
      event: 'offline_sync_note',
      distinct_id: 'user_saas_0',
      timestamp: new Date(skewNowMs + skewMs - 20_000).toISOString(),
      properties: { $groups: { company: 'acme' }, source: 'offline_queue' },
    });
    const { ack: skewAck } = await ingestBatch(ctx, proj, [skewedEvent], {
      encoding: 'zstd',
      sentAt: new Date(skewNowMs + skewMs).toISOString(),
      context: 'T4-01 skewed clock zstd event',
    });
    assertEqual(skewAck.accepted, 1, 'Skewed clock event accepted 1');

    // Total unique persisted events: 63 + 84 + 75 + 3 + 1 = 226
    await pollUntil(
      async () => {
        const res = await ctx.http.runSqlQuery(
          proj.projectId,
          { sql: 'SELECT COUNT(*) AS cnt FROM events_v' },
          proj.adminAuth,
        );
        const parsed = assertSqlQueryResponse(res, 'T4-01 WAL flush barrier');
        return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'events_v.cnt'));
      },
      (cnt) => cnt === 226,
      {
        signal: ctx.signal,
        description: 'all 226 unique T4-01 events flushed to events_v',
        timeoutMs: 10_000,
        intervalMs: 120,
      },
    );

    // 1. Verify Identity Merge ($set_once preserved) & Clock-Skew Correction
    const user0 = await waitForPerson(
      ctx,
      proj,
      'user_saas_0',
      (p) => p.is_identified && p.distinct_ids.includes('anon_saas_0'),
    );
    const user0Detail = extractPersonDetail(
      await ctx.http.getPerson(proj.projectId, user0.id, proj.adminAuth),
      'T4-01 getPerson(user_saas_0)',
    );
    assertEqual(user0Detail.is_identified, true, 'user_saas_0 is_identified');
    assert(user0Detail.distinct_ids.includes('anon_saas_0'), 'user_saas_0 merged anon_saas_0');
    assertEqual(user0Detail.properties['plan'], 'enterprise', 'user_saas_0 plan=enterprise');
    assertEqual(
      user0Detail.properties['initial_channel'],
      'google',
      '$set_once initial_channel preserved across $identify merge',
    );

    const { byUuid } = await waitForEventUuids(ctx, proj, [skewedEvent.uuid], {
      distinct_id: 'user_saas_0',
    });
    const storedSkew = byUuid.get(skewedEvent.uuid);
    assertDefined(storedSkew, 'stored skewed event');
    assertCloseTo(
      storedSkew.timestampMs,
      expectedCorrectedMs,
      10_000,
      'Skewed +2h client timestamp must be server-corrected near skewNowMs - 20s',
    );

    // 2. B2B Group-Targeted Feature Flag
    const flagRes = await ctx.http.createFlag(
      proj.projectId,
      {
        key: 'enterprise_audit_log',
        name: 'Enterprise Audit Log',
        active: true,
        filters: {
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
          payloads: { true: { retention_days: 365 } },
          aggregation_group_type_index: 0,
        },
      },
      proj.adminAuth,
    );
    assertStatus(flagRes, [200, 201], 'T4-01 create enterprise_audit_log flag');

    const evalAcmeRes = await ctx.http.evaluateFlags(
      {
        distinct_id: 'user_saas_0',
        groups: { company: 'acme' },
        group_properties: { company: { plan: 'enterprise' } },
        only_evaluate_flags: ['enterprise_audit_log'],
      },
      { apiKey: proj.publicKey },
    );
    assertStatus(evalAcmeRes, 200, 'T4-01 eval acme flag');
    const evalAcme = assertJsonShape(
      evalAcmeRes.json,
      ['flags', 'payloads', 'errors_while_computing_flags', 'request_id'],
      'T4-01 eval acme',
    );
    assertEqual(asRecord(evalAcme['flags'], 'flags')['enterprise_audit_log'], true, 'acme enabled');
    assertEqual(
      asRecord(evalAcme['payloads'], 'payloads')['enterprise_audit_log'],
      { retention_days: 365 },
      'acme payload',
    );

    const evalInitechRes = await ctx.http.evaluateFlags(
      {
        distinct_id: 'user_saas_20',
        groups: { company: 'initech' },
        group_properties: { company: { plan: 'free' } },
        only_evaluate_flags: ['enterprise_audit_log'],
      },
      { apiKey: proj.publicKey },
    );
    assertStatus(evalInitechRes, 200, 'T4-01 eval initech flag');
    const evalInitech = assertJsonShape(
      evalInitechRes.json,
      ['flags', 'payloads', 'errors_while_computing_flags', 'request_id'],
      'T4-01 eval initech',
    );
    assertEqual(
      asRecord(evalInitech['flags'], 'flags')['enterprise_audit_log'],
      false,
      'initech disabled',
    );
    assertEqual(
      asRecord(evalInitech['payloads'], 'payloads')['enterprise_audit_log'],
      undefined,
      'initech payload omitted',
    );

    // 3. Dynamic Cohort (Enterprise Accounts = 8 identified Acme users)
    const cohortRes = await ctx.http.createCohort(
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
    const createdCohort = extractCohort(cohortRes, 'T4-01 createCohort');
    const cohortsList = extractCohortsList(
      await ctx.http.listCohorts(proj.projectId, proj.adminAuth),
      'T4-01 listCohorts',
    );
    const listedCohort = cohortsList.find((c) => c.id === createdCohort.id);
    assertDefined(listedCohort, 'Enterprise Accounts cohort must appear in listCohorts');
    if (listedCohort.count !== undefined) {
      assertEqual(listedCohort.count, 8, 'Enterprise Accounts cohort count === 8');
    }

    // 4. All 5 Analytics Endpoints Strictly < 300 ms
    const overviewRes = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
      date_from: isoUtcDate(30, baseMs),
      date_to: isoUtcDate(0, baseMs),
    });
    assertStatus(overviewRes, 200, 'T4-01 overview');
    assertLatencyUnder(overviewRes.durationMs, 300, 'T4-01 overview SLA');
    const ovBody = assertJsonObject(overviewRes, 'T4-01 overview');
    assertEqual(extractNumber(ovBody, ['dau'], 'overview.dau'), 3, 'Overview DAU === 3');
    assertInRange(extractNumber(ovBody, ['wau'], 'overview.wau'), 15, 30, 'Overview WAU in [15,30]');
    assertInRange(extractNumber(ovBody, ['mau'], 'overview.mau'), 30, 33, 'Overview MAU');
    assertEqual(
      extractNumber(ovBody, ['total_events', 'events_count', 'events'], 'overview.total_events'),
      226,
      'Overview total_events === 226',
    );

    const trendsRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
      event: 'feature_used',
      interval: 'day',
      date_from: isoUtcDate(7, baseMs),
      date_to: isoUtcDate(1, baseMs),
    });
    assertStatus(trendsRes, 200, 'T4-01 trends');
    assertLatencyUnder(trendsRes.durationMs, 300, 'T4-01 trends SLA');
    const trendCounts = extractDailyTrendCounts(
      assertJsonObject(trendsRes, 'T4-01 trends'),
      'T4-01 trends',
    );
    const expectedDailyCounts = [18, 15, 12, 9, 9, 6, 6] as const;
    for (let i = 0; i < expectedDailyCounts.length; i++) {
      const dayKey = isoUtcDate(7 - i, baseMs);
      assertEqual(
        trendCounts.get(dayKey),
        expectedDailyCounts[i],
        `Trends feature_used on ${dayKey}`,
      );
    }

    const acqRes = await ctx.http.getAcquisition(proj.projectId, proj.adminAuth, {
      date_from: isoUtcDate(9, baseMs),
      date_to: isoUtcDate(0, baseMs),
    });
    assertStatus(acqRes, 200, 'T4-01 acquisition');
    assertLatencyUnder(acqRes.durationMs, 300, 'T4-01 acquisition SLA');
    const acqBody = assertJsonObject(acqRes, 'T4-01 acquisition');
    const utmList = extractArray(
      acqBody,
      ['utm_sources', 'sources', 'utms', 'campaigns'],
      'T4-01 acquisition.utm_sources',
    );
    const utmMap = extractBucketCounts(
      utmList,
      ['utm_source', 'source', 'key', 'name', 'value'],
      ['count', 'users', 'visitors', 'events', 'total'],
      'T4-01 utm_sources',
    );
    assertEqual(utmMap.get('google'), 15, 'Acquisition utm_source=google === 15');
    assertEqual(utmMap.get('newsletter'), 10, 'Acquisition utm_source=newsletter === 10');
    assertEqual(utmMap.get('organic'), 5, 'Acquisition utm_source=organic === 5');

    const landingList = extractArray(
      acqBody,
      ['landing_pages', 'pages', 'paths'],
      'T4-01 acquisition.landing_pages',
    );
    const landingMap = extractBucketCounts(
      landingList,
      ['landing_page', 'pathname', 'path', 'page', 'key', 'url'],
      ['count', 'users', 'visitors', 'events', 'total'],
      'T4-01 landing_pages',
    );
    assertEqual(landingMap.get('/pricing'), 15, 'Acquisition /pricing === 15');
    assertEqual(landingMap.get('/features'), 10, 'Acquisition /features === 10');
    assertEqual(landingMap.get('/docs'), 5, 'Acquisition /docs === 5');

    const funnelRes = await ctx.http.queryFunnels(
      proj.projectId,
      {
        steps: [
          { event: 'landing' },
          { event: 'signup' },
          { event: 'workspace_created' },
          { event: 'invited_teammate' },
          { event: 'upgraded' },
        ],
        order: 'ordered',
        window_seconds: 3_600,
        date_from: isoUtcDate(9, baseMs),
        date_to: isoUtcDate(0, baseMs),
      },
      proj.adminAuth,
    );
    assertStatus(funnelRes, 200, 'T4-01 5-step funnel');
    assertLatencyUnder(funnelRes.durationMs, 300, 'T4-01 funnel SLA');
    const funnelSteps = extractArray(
      assertJsonObject(funnelRes, 'T4-01 funnel'),
      ['steps', 'results', 'data'],
      'T4-01 funnel.steps',
    ).map((s, idx) =>
      extractNumber(
        asRecord(s, `funnel[${idx}]`),
        ['count', 'users', 'persons'],
        `funnel[${idx}].count`,
      ),
    );
    assertMonotonicNonIncreasing(funnelSteps, 'T4-01 funnel monotonic');
    assertEqual(
      funnelSteps,
      [30, 24, 18, 12, 6],
      '5-step activation funnel stitched across anonymous landing -> identified upgraded',
    );

    const retentionRes = await ctx.http.queryRetention(
      proj.projectId,
      {
        birth_event: 'signup',
        return_event: 'feature_used',
        period: 'day',
        total_periods: 8,
        retention_type: 'first_time',
        date_from: isoUtcDate(8, baseMs),
        date_to: isoUtcDate(1, baseMs),
      },
      proj.adminAuth,
    );
    assertStatus(retentionRes, 200, 'T4-01 retention');
    assertLatencyUnder(retentionRes.durationMs, 300, 'T4-01 retention SLA');
    const retRows = extractRetentionRows(
      assertJsonObject(retentionRes, 'T4-01 retention'),
      'T4-01 retention',
    );
    const d0Date = isoUtcDate(8, baseMs);
    const cohortRow = retRows.find((r) => r.cohortDate === d0Date);
    assertDefined(cohortRow, `Retention matrix must contain birth cohort row for ${d0Date}`);
    assertEqual(
      cohortRow.counts.slice(0, 8),
      [24, 18, 15, 12, 9, 9, 6, 6],
      'D0..D7 retention cohort counts must equal [24, 18, 15, 12, 9, 9, 6, 6]',
    );

    // 5. Read-Only SQL Console Exact Parity
    const groupSql = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT event_name, COUNT(*) AS cnt FROM events_v GROUP BY event_name' },
        proj.adminAuth,
      ),
      'T4-01 SQL event breakdown',
    );
    const sqlCounts = new Map<string, number>();
    for (let i = 0; i < groupSql.rows.length; i++) {
      const row = groupSql.rows[i];
      const name = String(getSqlCell(groupSql.columns, row, 'event_name', `sql[${i}].event_name`));
      const cnt = Number(getSqlCell(groupSql.columns, row, 'cnt', `sql[${i}].cnt`));
      sqlCounts.set(name, cnt);
    }
    assertEqual(sqlCounts.get('landing'), 30, 'SQL landing=30');
    assertEqual(sqlCounts.get('signup'), 24, 'SQL signup=24');
    assertEqual(sqlCounts.get('workspace_created'), 18, 'SQL workspace_created=18');
    assertEqual(sqlCounts.get('invited_teammate'), 12, 'SQL invited_teammate=12');
    assertEqual(sqlCounts.get('upgraded'), 6, 'SQL upgraded=6');
    assertEqual(sqlCounts.get('feature_used'), 75, 'SQL feature_used=75');
    assertEqual(sqlCounts.get('dashboard_opened'), 3, 'SQL dashboard_opened=3 (0 retry duplicates)');
    assertEqual(sqlCounts.get('offline_sync_note'), 1, 'SQL offline_sync_note=1');

    const totalSql = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT COUNT(*) AS total FROM events_v' },
        proj.adminAuth,
      ),
      'T4-01 SQL total events',
    );
    assertEqual(
      Number(getSqlCell(totalSql.columns, totalSql.rows[0], 'total', 'sql.total')),
      226,
      'SQL total === Overview total_events (226)',
    );

    const groupsCountSql = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT COUNT(*) AS cnt FROM groups' },
        proj.adminAuth,
      ),
      'T4-01 SQL groups count',
    );
    assertEqual(
      Number(getSqlCell(groupsCountSql.columns, groupsCountSql.rows[0], 'cnt', 'sql.groups')),
      3,
      'SQL groups count === 3',
    );

    const personsCountSql = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT COUNT(*) AS cnt FROM persons' },
        proj.adminAuth,
      ),
      'T4-01 SQL persons count',
    );
    const personCount = Number(
      getSqlCell(personsCountSql.columns, personsCountSql.rows[0], 'cnt', 'sql.persons'),
    );
    // 30 users (24 merged + 6 anon), plus optionally up to 3 $groupidentify setup actors if materialized as persons
    assertInRange(personCount, 30, 33, 'SQL persons count reflects 24 merges (never 54 unmerged)');
    const expectedNonSetupCheck = extractOptionalNumber(ovBody, ['mau']);
    if (expectedNonSetupCheck !== undefined) {
      assertInRange(
        Math.abs(personCount - expectedNonSetupCheck),
        0,
        3,
        'SQL persons count aligns with Overview MAU',
      );
    }
  },
};
