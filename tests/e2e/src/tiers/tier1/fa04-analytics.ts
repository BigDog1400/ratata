import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertLatencyUnder,
  assertMonotonicNonIncreasing,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  assertConversionRateMatches,
  bootstrapProject,
  extractArray,
  extractCohort,
  extractCohortsList,
  extractEventsPage,
  extractNumber,
  extractOptionalNumber,
  extractPersonsPage,
  extractString,
  generateUuidV7,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  recentPastIso,
  uniqueId,
  utcNoonIso,
  utcNoonMs,
  waitForEventUuids,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

function extractBucketCountMap(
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

function extractDailyTrendSeries(
  body: Record<string, unknown>,
  context: string,
): readonly {
  readonly date: string;
  readonly count: number;
  readonly uniqueUsers?: number;
}[] {
  const candidates = extractArray(body, ['series', 'data', 'points', 'buckets', 'results'], context);
  // Support either flat array of daily points OR PostHog-style series wrapper [{ data: [...], labels: [...] }]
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
    assertEqual(dataArr.length, labelsArr.length, `${context} series data/labels length`);
    return dataArr.map((val, idx) => {
      const label = String(labelsArr[idx] ?? '').slice(0, 10);
      assert(typeof val === 'number' && Number.isFinite(val), `${context} data[${idx}] finite`);
      return { date: label, count: val };
    });
  }

  return candidates.map((entry, idx) => {
    const rec = asRecord(entry, `${context}[${idx}]`);
    const rawDate = extractString(rec, ['date', 'day', 'bucket', 'period', 'timestamp', 'label'], `${context}[${idx}].date`);
    const date = rawDate.slice(0, 10);
    const count = extractNumber(rec, ['count', 'value', 'total', 'events'], `${context}[${idx}].count`);
    const uniqueUsers = extractOptionalNumber(rec, [
      'unique_users',
      'unique_actors',
      'dau',
      'persons',
      'unique',
    ]);
    return { date, count, uniqueUsers };
  });
}

function extractRetentionMatrix(
  body: Record<string, unknown>,
  context: string,
): readonly { readonly cohortDate: string; readonly counts: readonly number[] }[] {
  const rows = extractArray(body, ['cohorts', 'rows', 'matrix', 'results', 'data'], context);
  return rows.map((item, idx) => {
    const rec = asRecord(item, `${context}[${idx}]`);
    const rawDate = extractString(
      rec,
      ['date', 'cohort_date', 'cohort', 'label', 'period_start'],
      `${context}[${idx}].date`,
    );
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
      return extractNumber(cellObj, ['count', 'users', 'persons', 'value'], `${context}[${idx}][${cIdx}]`);
    });
    return { cohortDate: rawDate.slice(0, 10), counts };
  });
}

export const fa04AnalyticsTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA04-01',
    name: 'Overview metrics (DAU/WAU/MAU, total events, active sessions, top events, < 300ms)',
    description:
      'Seeds 7 events across 3 users and 4 sessions inside today UTC and verifies Overview counts, descending top_events ranking, and < 300ms query SLA.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'overview', 'dau-wau-mau', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-overview');
      const u1 = uniqueId('u1');
      const u2 = uniqueId('u2');
      const u3 = uniqueId('u3');
      const s1 = generateUuidV7();
      const s2 = generateUuidV7();
      const s3 = generateUuidV7();
      const s4 = generateUuidV7();

      const baseMs = Date.now();
      const events = [
        makeEvent({ event: '$pageview', distinct_id: u1, timestamp: recentPastIso(45, baseMs), properties: { $session_id: s1 } }),
        makeEvent({ event: '$pageview', distinct_id: u1, timestamp: recentPastIso(40, baseMs), properties: { $session_id: s2 } }),
        makeEvent({ event: '$pageview', distinct_id: u2, timestamp: recentPastIso(35, baseMs), properties: { $session_id: s3 } }),
        makeEvent({ event: '$pageview', distinct_id: u3, timestamp: recentPastIso(30, baseMs), properties: { $session_id: s4 } }),
        makeEvent({ event: 'button_clicked', distinct_id: u1, timestamp: recentPastIso(20, baseMs), properties: { $session_id: s1 } }),
        makeEvent({ event: 'button_clicked', distinct_id: u2, timestamp: recentPastIso(15, baseMs), properties: { $session_id: s3 } }),
        makeEvent({ event: 'checkout_started', distinct_id: u3, timestamp: recentPastIso(5, baseMs), properties: { $session_id: s4 } }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-01 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const res = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
        date_from: isoUtcDate(30, baseMs),
        date_to: isoUtcDate(0, baseMs),
      });
      assertStatus(res, 200, 'T1-FA04-01 overview');
      assertLatencyUnder(res.durationMs, 300, 'T1-FA04-01 overview SLA');

      const body = assertJsonObject(res, 'T1-FA04-01 overview body');
      assertEqual(extractNumber(body, ['dau'], 'overview.dau'), 3, 'DAU');
      assertEqual(extractNumber(body, ['wau'], 'overview.wau'), 3, 'WAU');
      assertEqual(extractNumber(body, ['mau'], 'overview.mau'), 3, 'MAU');
      assertEqual(
        extractNumber(body, ['total_events', 'events_count', 'event_count'], 'overview.total_events'),
        7,
        'total_events',
      );
      assertEqual(
        extractNumber(
          body,
          ['active_sessions', 'sessions', 'total_sessions', 'session_count'],
          'overview.active_sessions',
        ),
        4,
        'active_sessions',
      );

      const topRaw = extractArray(body, ['top_events', 'events'], 'overview.top_events');
      assert(topRaw.length >= 3, `Expected >= 3 top_events, got ${topRaw.length}`);
      const parsedTop = topRaw.map((item, idx) => {
        const rec = asRecord(item, `top_events[${idx}]`);
        return {
          name: extractString(rec, ['event', 'event_name', 'name'], `top_events[${idx}].name`),
          count: extractNumber(rec, ['count', 'total'], `top_events[${idx}].count`),
        };
      });

      assertMonotonicNonIncreasing(
        parsedTop.map((t) => t.count),
        'overview top_events counts',
      );
      assertEqual(parsedTop[0]?.name, '$pageview', 'top_events[0] name');
      assertEqual(parsedTop[0]?.count, 4, 'top_events[0] count');
      assertEqual(parsedTop[1]?.name, 'button_clicked', 'top_events[1] name');
      assertEqual(parsedTop[1]?.count, 2, 'top_events[1] count');
      assertEqual(parsedTop[2]?.name, 'checkout_started', 'top_events[2] name');
      assertEqual(parsedTop[2]?.count, 1, 'top_events[2] count');
    },
  },
  {
    id: 'T1-FA04-02',
    name: 'Trends daily counts & unique actors matching seeded events (< 300ms)',
    description:
      'Seeds multi-day event series across 3 completed past UTC days plus an unrelated noise event, and verifies exact daily totals, unique actor counts, and < 300ms latency.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'trends', 'daily-series', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-trends');
      const baseMs = Date.now();
      const d3 = isoUtcDate(3, baseMs);
      const d2 = isoUtcDate(2, baseMs);
      const d1 = isoUtcDate(1, baseMs);
      const u1 = uniqueId('tr_u1');
      const u2 = uniqueId('tr_u2');
      const u3 = uniqueId('tr_u3');

      const events = [
        // d3: 3 feature_used (u1 x2, u2 x1) => count 3, unique 2
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(3, 0, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(3, 10, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u2, timestamp: utcNoonIso(3, 20, baseMs) }),
        // d2: 5 feature_used (u1 x2, u2 x2, u3 x1) => count 5, unique 3
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(2, 0, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(2, 10, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u2, timestamp: utcNoonIso(2, 20, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u2, timestamp: utcNoonIso(2, 30, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u3, timestamp: utcNoonIso(2, 40, baseMs) }),
        // d1: 2 feature_used (u1 x2) => count 2, unique 1 + 4 noise_event
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(1, 0, baseMs) }),
        makeEvent({ event: 'feature_used', distinct_id: u1, timestamp: utcNoonIso(1, 10, baseMs) }),
        makeEvent({ event: 'noise_event', distinct_id: u1, timestamp: utcNoonIso(1, 20, baseMs) }),
        makeEvent({ event: 'noise_event', distinct_id: u2, timestamp: utcNoonIso(1, 30, baseMs) }),
        makeEvent({ event: 'noise_event', distinct_id: u3, timestamp: utcNoonIso(1, 40, baseMs) }),
        makeEvent({ event: 'noise_event', distinct_id: u3, timestamp: utcNoonIso(1, 50, baseMs) }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-02 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const res = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
        event: 'feature_used',
        interval: 'day',
        date_from: d3,
        date_to: d1,
      });
      assertStatus(res, 200, 'T1-FA04-02 trends');
      assertLatencyUnder(res.durationMs, 300, 'T1-FA04-02 trends SLA');

      const body = assertJsonObject(res, 'T1-FA04-02 trends body');
      const series = extractDailyTrendSeries(body, 'T1-FA04-02 trends');
      const byDate = new Map(series.map((p) => [p.date, p]));

      assertEqual(byDate.get(d3)?.count, 3, `trends count on ${d3}`);
      assertEqual(byDate.get(d2)?.count, 5, `trends count on ${d2}`);
      assertEqual(byDate.get(d1)?.count, 2, `trends count on ${d1}`);

      const d3Point = byDate.get(d3);
      const d2Point = byDate.get(d2);
      const d1Point = byDate.get(d1);
      if (
        d3Point?.uniqueUsers !== undefined &&
        d2Point?.uniqueUsers !== undefined &&
        d1Point?.uniqueUsers !== undefined
      ) {
        assertEqual(d3Point.uniqueUsers, 2, `unique actors on ${d3}`);
        assertEqual(d2Point.uniqueUsers, 3, `unique actors on ${d2}`);
        assertEqual(d1Point.uniqueUsers, 1, `unique actors on ${d1}`);
      } else {
        const dauRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
          event: 'feature_used',
          interval: 'day',
          date_from: d3,
          date_to: d1,
          math: 'dau',
        });
        assertStatus(dauRes, 200, 'T1-FA04-02 trends math=dau');
        assertLatencyUnder(dauRes.durationMs, 300, 'T1-FA04-02 trends math=dau SLA');
        const dauBody = assertJsonObject(dauRes, 'T1-FA04-02 dau body');
        const dauSeries = extractDailyTrendSeries(dauBody, 'T1-FA04-02 dau trends');
        const dauByDate = new Map(dauSeries.map((p) => [p.date, p.count]));
        assertEqual(dauByDate.get(d3), 2, `dau trends on ${d3}`);
        assertEqual(dauByDate.get(d2), 3, `dau trends on ${d2}`);
        assertEqual(dauByDate.get(d1), 1, `dau trends on ${d1}`);
      }
    },
  },
  {
    id: 'T1-FA04-03',
    name: 'Acquisition UTMs, $referrer & landing pages (< 300ms)',
    description:
      'Seeds 4 attributed $pageview visitors with UTM tags, referrers, and landing pathnames, verifying exact Acquisition breakdown counts and < 300ms SLA.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'acquisition', 'utm', 'referrer', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-acq');
      const baseMs = Date.now();
      const ts = utcNoonIso(1, 0, baseMs);

      const events = [
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('v1'),
          timestamp: ts,
          properties: {
            utm_source: 'google',
            utm_medium: 'cpc',
            utm_campaign: 'spring_launch',
            $referrer: 'https://www.google.com/search?q=analytics',
            $referring_domain: 'www.google.com',
            $current_url: 'https://ratata.example/pricing?utm_source=google',
            $pathname: '/pricing',
          },
        }),
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('v2'),
          timestamp: utcNoonIso(1, 5, baseMs),
          properties: {
            utm_source: 'google',
            utm_medium: 'cpc',
            utm_campaign: 'spring_launch',
            $referrer: 'https://www.google.com/search?q=self+hosted',
            $referring_domain: 'www.google.com',
            $current_url: 'https://ratata.example/pricing?utm_source=google',
            $pathname: '/pricing',
          },
        }),
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('v3'),
          timestamp: utcNoonIso(1, 10, baseMs),
          properties: {
            utm_source: 'github',
            utm_medium: 'referral',
            utm_campaign: 'readme_badge',
            $referrer: 'https://github.com/BigDog1400/ratata',
            $referring_domain: 'github.com',
            $current_url: 'https://ratata.example/docs',
            $pathname: '/docs',
          },
        }),
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('v4'),
          timestamp: utcNoonIso(1, 15, baseMs),
          properties: {
            utm_source: 'newsletter',
            utm_medium: 'email',
            utm_campaign: 'weekly_digest',
            $referrer: 'https://substack.example/post/1',
            $referring_domain: 'substack.example',
            $current_url: 'https://ratata.example/pricing',
            $pathname: '/pricing',
          },
        }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-03 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const res = await ctx.http.getAcquisition(proj.projectId, proj.adminAuth, {
        date_from: isoUtcDate(7, baseMs),
        date_to: isoUtcDate(0, baseMs),
      });
      assertStatus(res, 200, 'T1-FA04-03 acquisition');
      assertLatencyUnder(res.durationMs, 300, 'T1-FA04-03 acquisition SLA');

      const body = assertJsonObject(res, 'T1-FA04-03 acquisition body');

      const utmRaw = extractArray(
        body,
        ['utm_sources', 'utm', 'sources', 'campaigns'],
        'acquisition.utm',
      );
      const utmCounts = extractBucketCountMap(
        utmRaw,
        ['utm_source', 'source', 'key', 'name', 'value'],
        ['count', 'users', 'visitors', 'events', 'total'],
        'acquisition.utm',
      );
      assertEqual(utmCounts.get('google'), 2, 'utm_source=google count');
      assertEqual(utmCounts.get('github'), 1, 'utm_source=github count');
      assertEqual(utmCounts.get('newsletter'), 1, 'utm_source=newsletter count');

      const refRaw = extractArray(
        body,
        ['referrers', 'referring_domains'],
        'acquisition.referrers',
      );
      const refCounts = extractBucketCountMap(
        refRaw,
        ['referring_domain', 'domain', 'referrer', 'key', 'name', 'value'],
        ['count', 'users', 'visitors', 'events', 'total'],
        'acquisition.referrers',
      );
      const googleRefCount = [...refCounts.entries()]
        .filter(([k]) => k.toLowerCase().includes('google.com'))
        .reduce((sum, [, c]) => sum + c, 0);
      const githubRefCount = [...refCounts.entries()]
        .filter(([k]) => k.toLowerCase().includes('github.com'))
        .reduce((sum, [, c]) => sum + c, 0);
      assertEqual(googleRefCount, 2, 'google referrer count');
      assertEqual(githubRefCount, 1, 'github.com referrer count');

      const pagesRaw = extractArray(
        body,
        ['landing_pages', 'pages', 'pathnames'],
        'acquisition.landing_pages',
      );
      const pageCounts = extractBucketCountMap(
        pagesRaw,
        ['pathname', 'path', 'landing_page', 'url', 'key', 'name', 'value'],
        ['count', 'users', 'visitors', 'events', 'total'],
        'acquisition.landing_pages',
      );
      const pricingCount = [...pageCounts.entries()]
        .filter(([k]) => k === '/pricing' || k.includes('/pricing'))
        .reduce((sum, [, c]) => sum + c, 0);
      const docsCount = [...pageCounts.entries()]
        .filter(([k]) => k === '/docs' || k.includes('/docs'))
        .reduce((sum, [, c]) => sum + c, 0);
      assertEqual(pricingCount, 3, 'landing page /pricing count');
      assertEqual(docsCount, 1, 'landing page /docs count');
    },
  },
  {
    id: 'T1-FA04-04',
    name: 'Multi-step Activation Funnels (ordered & unordered, window, rates, time-to-convert)',
    description:
      'Seeds 6 users covering fast/slow conversions, drop-offs, expired conversion window, and reversed order, validating ordered [6,4,2] and unordered [6,*,3] funnel math in < 300ms.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'funnels', 'ordered', 'unordered', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-funnels');
      const baseMs = Date.now();
      const t0 = utcNoonMs(1, 0, baseMs);
      const tsAt = (sec: number): string => new Date(t0 + sec * 1_000).toISOString();

      const uFast = uniqueId('f_fast');
      const uSlow = uniqueId('f_slow');
      const uDrop2 = uniqueId('f_drop2');
      const uDrop1 = uniqueId('f_drop1');
      const uExpired = uniqueId('f_expired');
      const uReversed = uniqueId('f_reversed');

      const events = [
        // u_fast: full ordered within 180s
        makeEvent({ event: 'landing_viewed', distinct_id: uFast, timestamp: tsAt(0) }),
        makeEvent({ event: 'signup_completed', distinct_id: uFast, timestamp: tsAt(60) }),
        makeEvent({ event: 'first_report_created', distinct_id: uFast, timestamp: tsAt(180) }),
        // u_slow: full ordered within 360s
        makeEvent({ event: 'landing_viewed', distinct_id: uSlow, timestamp: tsAt(0) }),
        makeEvent({ event: 'signup_completed', distinct_id: uSlow, timestamp: tsAt(120) }),
        makeEvent({ event: 'first_report_created', distinct_id: uSlow, timestamp: tsAt(360) }),
        // u_drop_s2: stops at step 2
        makeEvent({ event: 'landing_viewed', distinct_id: uDrop2, timestamp: tsAt(0) }),
        makeEvent({ event: 'signup_completed', distinct_id: uDrop2, timestamp: tsAt(90) }),
        // u_drop_s1: stops at step 1
        makeEvent({ event: 'landing_viewed', distinct_id: uDrop1, timestamp: tsAt(0) }),
        // u_expired: step 3 occurs at +7200s (> 3600s window)
        makeEvent({ event: 'landing_viewed', distinct_id: uExpired, timestamp: tsAt(0) }),
        makeEvent({ event: 'signup_completed', distinct_id: uExpired, timestamp: tsAt(100) }),
        makeEvent({ event: 'first_report_created', distinct_id: uExpired, timestamp: tsAt(7200) }),
        // u_reversed: out of order within 120s (counts in unordered, fails ordered step 2+)
        makeEvent({ event: 'signup_completed', distinct_id: uReversed, timestamp: tsAt(0) }),
        makeEvent({ event: 'first_report_created', distinct_id: uReversed, timestamp: tsAt(60) }),
        makeEvent({ event: 'landing_viewed', distinct_id: uReversed, timestamp: tsAt(120) }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-04 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const baseQuery = {
        steps: [
          { event: 'landing_viewed' },
          { event: 'signup_completed' },
          { event: 'first_report_created' },
        ],
        window_seconds: 3600,
        date_from: isoUtcDate(2, baseMs),
        date_to: isoUtcDate(0, baseMs),
      };

      // Query 1: ordered funnel
      const orderedRes = await ctx.http.queryFunnels(
        proj.projectId,
        { ...baseQuery, order: 'ordered' },
        proj.adminAuth,
      );
      assertStatus(orderedRes, 200, 'T1-FA04-04 ordered funnel');
      assertLatencyUnder(orderedRes.durationMs, 300, 'T1-FA04-04 ordered funnel SLA');

      const orderedBody = assertJsonObject(orderedRes, 'ordered funnel body');
      const orderedStepsRaw = extractArray(orderedBody, ['steps', 'results', 'data'], 'ordered steps');
      assertEqual(orderedStepsRaw.length, 3, 'ordered funnel has 3 steps');

      const orderedSteps = orderedStepsRaw.map((s, idx) => asRecord(s, `orderedSteps[${idx}]`));
      const orderedCounts = orderedSteps.map((s, idx) =>
        extractNumber(s, ['count', 'users', 'persons'], `orderedSteps[${idx}].count`),
      );
      assertEqual(orderedCounts, [6, 4, 2], 'ordered funnel step counts');
      assertMonotonicNonIncreasing(orderedCounts, 'ordered funnel counts');

      const step0 = orderedSteps[0];
      const step1 = orderedSteps[1];
      const step2 = orderedSteps[2];
      assertDefined(step0, 'step 0');
      assertDefined(step1, 'step 1');
      assertDefined(step2, 'step 2');

      const rate0 = extractOptionalNumber(step0, ['conversion_rate', 'rate', 'overall_conversion_rate']);
      if (rate0 !== undefined) {
        assertConversionRateMatches(rate0, 1.0, 0.01, 'step 1 rate');
      }
      const rate1 = extractNumber(
        step1,
        ['conversion_rate', 'rate', 'step_conversion_rate', 'overall_conversion_rate'],
        'step 2 conversion_rate',
      );
      assertConversionRateMatches(rate1, 4 / 6, 0.01, 'step 2 conversion rate');

      const rate2 = extractNumber(
        step2,
        ['conversion_rate', 'rate', 'overall_conversion_rate', 'step_conversion_rate'],
        'step 3 conversion_rate',
      );
      // Accept either overall conversion (2/6) or step-over-step conversion (2/4) strictly
      try {
        assertConversionRateMatches(rate2, 2 / 6, 0.01, 'step 3 overall rate');
      } catch {
        assertConversionRateMatches(rate2, 2 / 4, 0.01, 'step 3 step-over-step rate');
      }

      const ttc1 = extractNumber(
        step1,
        [
          'median_conversion_time_seconds',
          'average_conversion_time_seconds',
          'avg_time_to_convert_seconds',
          'median_time_to_convert_seconds',
          'average_conversion_time',
          'median_conversion_time',
        ],
        'step 2 time-to-convert',
      );
      const ttc2 = extractNumber(
        step2,
        [
          'median_conversion_time_seconds',
          'average_conversion_time_seconds',
          'avg_time_to_convert_seconds',
          'median_time_to_convert_seconds',
          'average_conversion_time',
          'median_conversion_time',
        ],
        'step 3 time-to-convert',
      );
      assertInRange(ttc1, 1, 3599, 'step 2 time-to-convert within (0, 3600)s');
      assertInRange(ttc2, 1, 3599, 'step 3 time-to-convert within (0, 3600)s');

      // Query 2: unordered funnel
      const unorderedRes = await ctx.http.queryFunnels(
        proj.projectId,
        { ...baseQuery, order: 'unordered' },
        proj.adminAuth,
      );
      assertStatus(unorderedRes, 200, 'T1-FA04-04 unordered funnel');
      assertLatencyUnder(unorderedRes.durationMs, 300, 'T1-FA04-04 unordered funnel SLA');

      const unorderedBody = assertJsonObject(unorderedRes, 'unordered funnel body');
      const unorderedStepsRaw = extractArray(
        unorderedBody,
        ['steps', 'results', 'data'],
        'unordered steps',
      );
      assertEqual(unorderedStepsRaw.length, 3, 'unordered funnel has 3 steps');
      const unorderedCounts = unorderedStepsRaw.map((s, idx) =>
        extractNumber(
          asRecord(s, `unorderedSteps[${idx}]`),
          ['count', 'users', 'persons'],
          `unorderedSteps[${idx}].count`,
        ),
      );
      assertEqual(unorderedCounts[0], 6, 'unordered step 1 count');
      assertEqual(
        unorderedCounts[2],
        3,
        'unordered final step must include u_fast, u_slow, and u_reversed while excluding u_expired',
      );
    },
  },
  {
    id: 'T1-FA04-05',
    name: 'Cohort Retention (day & week matrices from birth -> return event)',
    description:
      'Seeds two historical birth cohorts (10d ago and 9d ago) with exact daily and +7d return events, verifying both daily and weekly retention matrices under < 300ms SLA.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'retention', 'cohort-matrix', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-retention');
      const baseMs = Date.now();
      const day10 = isoUtcDate(10, baseMs);
      const day9 = isoUtcDate(9, baseMs);

      const a1 = uniqueId('ret_a1');
      const a2 = uniqueId('ret_a2');
      const a3 = uniqueId('ret_a3');
      const a4 = uniqueId('ret_a4');
      const b1 = uniqueId('ret_b1');
      const b2 = uniqueId('ret_b2');

      const events = [
        // Cohort A (daysAgo=10): 4 signups
        makeEvent({ event: 'user_signed_up', distinct_id: a1, timestamp: utcNoonIso(10, 0, baseMs) }),
        makeEvent({ event: 'user_signed_up', distinct_id: a2, timestamp: utcNoonIso(10, 5, baseMs) }),
        makeEvent({ event: 'user_signed_up', distinct_id: a3, timestamp: utcNoonIso(10, 10, baseMs) }),
        makeEvent({ event: 'user_signed_up', distinct_id: a4, timestamp: utcNoonIso(10, 15, baseMs) }),
        // Cohort A +1d (daysAgo=9): a1, a2, a3
        makeEvent({ event: 'app_opened', distinct_id: a1, timestamp: utcNoonIso(9, 0, baseMs) }),
        makeEvent({ event: 'app_opened', distinct_id: a2, timestamp: utcNoonIso(9, 5, baseMs) }),
        makeEvent({ event: 'app_opened', distinct_id: a3, timestamp: utcNoonIso(9, 10, baseMs) }),
        // Cohort A +2d (daysAgo=8): a1, a2
        makeEvent({ event: 'app_opened', distinct_id: a1, timestamp: utcNoonIso(8, 0, baseMs) }),
        makeEvent({ event: 'app_opened', distinct_id: a2, timestamp: utcNoonIso(8, 5, baseMs) }),
        // Cohort A +7d (daysAgo=3): a1
        makeEvent({ event: 'app_opened', distinct_id: a1, timestamp: utcNoonIso(3, 0, baseMs) }),
        // Cohort B (daysAgo=9): b1, b2
        makeEvent({ event: 'user_signed_up', distinct_id: b1, timestamp: utcNoonIso(9, 20, baseMs) }),
        makeEvent({ event: 'user_signed_up', distinct_id: b2, timestamp: utcNoonIso(9, 25, baseMs) }),
        // Cohort B +1d (daysAgo=8): b1
        makeEvent({ event: 'app_opened', distinct_id: b1, timestamp: utcNoonIso(8, 20, baseMs) }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-05 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      // Query 1: daily retention
      const dayRes = await ctx.http.queryRetention(
        proj.projectId,
        {
          birth_event: 'user_signed_up',
          return_event: 'app_opened',
          period: 'day',
          total_periods: 8,
          retention_type: 'first_time',
          date_from: day10,
          date_to: isoUtcDate(1, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(dayRes, 200, 'T1-FA04-05 daily retention');
      assertLatencyUnder(dayRes.durationMs, 300, 'T1-FA04-05 daily retention SLA');

      const dayMatrix = extractRetentionMatrix(
        assertJsonObject(dayRes, 'daily retention body'),
        'daily retention',
      );
      const cohortA = dayMatrix.find((r) => r.cohortDate === day10);
      const cohortB = dayMatrix.find((r) => r.cohortDate === day9);
      assertDefined(cohortA, `daily retention row for ${day10}`);
      assertDefined(cohortB, `daily retention row for ${day9}`);

      assertEqual(cohortA.counts[0], 4, 'Cohort A period[0]');
      assertEqual(cohortA.counts[1], 3, 'Cohort A period[1]');
      assertEqual(cohortA.counts[2], 2, 'Cohort A period[2]');
      assertEqual(cohortA.counts[3], 0, 'Cohort A period[3]');
      assertEqual(cohortA.counts[7], 1, 'Cohort A period[7]');

      assertEqual(cohortB.counts[0], 2, 'Cohort B period[0]');
      assertEqual(cohortB.counts[1], 1, 'Cohort B period[1]');
      assertEqual(cohortB.counts[2], 0, 'Cohort B period[2]');

      // Query 2: weekly retention
      const weekRes = await ctx.http.queryRetention(
        proj.projectId,
        {
          birth_event: 'user_signed_up',
          return_event: 'app_opened',
          period: 'week',
          total_periods: 3,
          retention_type: 'first_time',
          date_from: isoUtcDate(14, baseMs),
          date_to: isoUtcDate(0, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(weekRes, 200, 'T1-FA04-05 weekly retention');
      assertLatencyUnder(weekRes.durationMs, 300, 'T1-FA04-05 weekly retention SLA');

      const weekMatrix = extractRetentionMatrix(
        assertJsonObject(weekRes, 'weekly retention body'),
        'weekly retention',
      );
      const totalPeriod0 = weekMatrix.reduce((sum, row) => sum + (row.counts[0] ?? 0), 0);
      assertEqual(totalPeriod0, 6, 'sum of weekly cohort period[0] sizes must equal 6');
      assert(
        weekMatrix.some((row) => (row.counts[1] ?? 0) >= 1),
        'at least one weekly cohort must show period[1] >= 1 (a1 returned +7d later)',
      );
    },
  },
  {
    id: 'T1-FA04-06',
    name: 'Dynamic & Static Cohorts CRUD (POST/GET/DELETE /api/admin/projects/:pid/cohorts)',
    description:
      'Seeds 3 persons, creates both a dynamic filter cohort and a static person_ids cohort, lists them, deletes the static cohort, and verifies deletion.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8],
    requirements: { requiresServer: true },
    tags: ['analytics', 'cohorts', 'crud', 'dynamic', 'static'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-cohorts');
      const uPro1 = uniqueId('pro1');
      const uPro2 = uniqueId('pro2');
      const uFree1 = uniqueId('free1');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: uPro1,
            properties: { $set: { plan: 'pro', country: 'US' } },
          }),
          makeEvent({
            event: '$identify',
            distinct_id: uPro2,
            properties: { $set: { plan: 'pro', country: 'US' } },
          }),
          makeEvent({
            event: '$identify',
            distinct_id: uFree1,
            properties: { $set: { plan: 'free', country: 'DE' } },
          }),
        ],
        { context: 'T1-FA04-06 seed persons' },
      );

      const pro1 = await waitForPerson(ctx, proj, uPro1, (p) => p.properties['plan'] === 'pro');
      await waitForPerson(ctx, proj, uPro2, (p) => p.properties['plan'] === 'pro');
      const free1 = await waitForPerson(ctx, proj, uFree1, (p) => p.properties['plan'] === 'free');

      // Create Dynamic Cohort
      const dynRes = await ctx.http.createCohort(
        proj.projectId,
        {
          name: 'Pro Plan Users',
          is_static: false,
          description: 'Active pro users',
          filters: { properties: [{ key: 'plan', operator: 'exact', value: 'pro' }] },
        },
        proj.adminAuth,
      );
      const dynCohort = extractCohort(dynRes, 'T1-FA04-06 create dynamic cohort');
      assertEqual(dynCohort.name, 'Pro Plan Users', 'dynamic cohort name');
      if (dynCohort.is_static !== undefined) {
        assertEqual(dynCohort.is_static, false, 'dynamic cohort is_static');
      }
      if (dynCohort.count !== undefined) {
        assertEqual(dynCohort.count, 2, 'dynamic cohort member count');
      }

      // Create Static Cohort
      const staticRes = await ctx.http.createCohort(
        proj.projectId,
        {
          name: 'VIP Beta Testers',
          is_static: true,
          description: 'Curated beta list',
          person_ids: [pro1.id, free1.id],
        },
        proj.adminAuth,
      );
      const staticCohort = extractCohort(staticRes, 'T1-FA04-06 create static cohort');
      assertEqual(staticCohort.name, 'VIP Beta Testers', 'static cohort name');
      if (staticCohort.is_static !== undefined) {
        assertEqual(staticCohort.is_static, true, 'static cohort is_static');
      }
      if (staticCohort.count !== undefined) {
        assertEqual(staticCohort.count, 2, 'static cohort member count');
      }

      // List cohorts
      const listRes = await ctx.http.listCohorts(proj.projectId, proj.adminAuth);
      assertLatencyUnder(listRes.durationMs, 300, 'T1-FA04-06 listCohorts SLA');
      const cohorts = extractCohortsList(listRes, 'T1-FA04-06 listCohorts');
      assert(
        cohorts.some((c) => c.id === dynCohort.id),
        'cohorts list must include dynamic cohort',
      );
      assert(
        cohorts.some((c) => c.id === staticCohort.id),
        'cohorts list must include static cohort',
      );

      // Delete static cohort
      const delRes = await ctx.http.deleteCohort(proj.projectId, staticCohort.id, proj.adminAuth);
      assertStatus(delRes, [200, 204], 'T1-FA04-06 delete static cohort');

      const afterRes = await ctx.http.listCohorts(proj.projectId, proj.adminAuth);
      const afterCohorts = extractCohortsList(afterRes, 'T1-FA04-06 listCohorts after delete');
      assert(
        !afterCohorts.some((c) => c.id === staticCohort.id),
        'deleted static cohort must not appear in list',
      );
      assert(
        afterCohorts.some((c) => c.id === dynCohort.id),
        'dynamic cohort must remain after deleting static cohort',
      );
    },
  },
  {
    id: 'T1-FA04-07',
    name: 'Cursor-paginated Events & Persons Explorer (GET .../events, GET .../persons)',
    description:
      'Seeds 12 staggered events across 7 persons and traverses cursor pagination across Events (limit=5) and Persons (limit=3), asserting 0 duplicates, complete coverage, event filtering, and < 300ms per page.',
    tier: 1,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'explorer', 'pagination', 'cursor', 'latency'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa04-explorer');
      const persons = Array.from({ length: 7 }, (_, i) => uniqueId(`p${i}`));
      const events = Array.from({ length: 12 }, (_, i) => {
        const distinctId = persons[i % persons.length];
        assertDefined(distinctId, `person[${i % persons.length}]`);
        return makeEvent({
          event: i < 4 ? 'alpha_event' : 'beta_event',
          distinct_id: distinctId,
          timestamp: recentPastIso(30 - i),
          seq: i + 1,
          properties: { idx: i },
        });
      });

      const expectedEventUuids = new Set(events.map((e) => e.uuid));
      await ingestBatch(ctx, proj, events, { context: 'T1-FA04-07 seed' });
      await waitForEventUuids(ctx, proj, [...expectedEventUuids]);

      // Events cursor traversal (limit=5)
      const seenEventUuids = new Set<string>();
      const observedTimestamps: number[] = [];
      let evCursor: string | undefined;
      let evPages = 0;

      for (let i = 0; i < 10; i++) {
        const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
          limit: 5,
          ...(evCursor !== undefined ? { cursor: evCursor } : {}),
        });
        assertLatencyUnder(res.durationMs, 300, `T1-FA04-07 events page ${i + 1} SLA`);
        const page = extractEventsPage(res, `T1-FA04-07 events page ${i + 1}`);
        evPages += 1;
        for (const ev of page.items) {
          assert(
            !seenEventUuids.has(ev.uuid),
            `Duplicate event UUID "${ev.uuid}" returned across cursor pages`,
          );
          seenEventUuids.add(ev.uuid);
          observedTimestamps.push(ev.timestampMs);
        }
        if (page.nextCursor === null) {
          break;
        }
        evCursor = page.nextCursor;
      }

      assert(evPages >= 3, `Expected >= 3 events pages with limit=5 for 12 events, got ${evPages}`);
      assertEqual(seenEventUuids.size, 12, 'exact count of unique paginated events');
      for (const expectedUuid of expectedEventUuids) {
        assert(seenEventUuids.has(expectedUuid), `Missing expected event UUID ${expectedUuid}`);
      }

      // Consistent monotonic timestamp ordering (either non-decreasing or non-increasing)
      let nonDecreasing = true;
      let nonIncreasing = true;
      for (let i = 1; i < observedTimestamps.length; i++) {
        const prev = observedTimestamps[i - 1];
        const curr = observedTimestamps[i];
        if (prev !== undefined && curr !== undefined) {
          if (curr < prev) nonDecreasing = false;
          if (curr > prev) nonIncreasing = false;
        }
      }
      if (!nonDecreasing && !nonIncreasing) {
        throw new E2EAssertionError(
          'EVENT_CURSOR_ORDER_INCONSISTENT',
          `Paginated event timestamps were neither monotonic ascending nor descending: ${observedTimestamps.join(', ')}`,
        );
      }

      // Events filtering
      const filteredRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        event: 'alpha_event',
        limit: 50,
      });
      assertLatencyUnder(filteredRes.durationMs, 300, 'T1-FA04-07 filtered events SLA');
      const filteredPage = extractEventsPage(filteredRes, 'T1-FA04-07 alpha_event filter');
      assertEqual(filteredPage.items.length, 4, 'alpha_event filtered count');
      for (const ev of filteredPage.items) {
        assertEqual(ev.event, 'alpha_event', 'filtered event name');
      }

      // Persons cursor traversal (limit=3)
      const seenPersonIds = new Set<string>();
      const seenDistinctIds = new Set<string>();
      let personCursor: string | undefined;
      let personPages = 0;

      for (let i = 0; i < 10; i++) {
        const res = await ctx.http.listPersons(proj.projectId, proj.adminAuth, {
          limit: 3,
          ...(personCursor !== undefined ? { cursor: personCursor } : {}),
        });
        assertLatencyUnder(res.durationMs, 300, `T1-FA04-07 persons page ${i + 1} SLA`);
        const page = extractPersonsPage(res, `T1-FA04-07 persons page ${i + 1}`);
        personPages += 1;
        for (const person of page.items) {
          assert(
            !seenPersonIds.has(person.id),
            `Duplicate person ID "${person.id}" returned across cursor pages`,
          );
          seenPersonIds.add(person.id);
          for (const did of person.distinct_ids) {
            seenDistinctIds.add(did);
          }
        }
        if (page.nextCursor === null) {
          break;
        }
        personCursor = page.nextCursor;
      }

      assert(
        personPages >= 3,
        `Expected >= 3 persons pages with limit=3 for 7 persons, got ${personPages}`,
      );
      assertEqual(seenPersonIds.size, 7, 'exact count of unique paginated persons');
      for (const did of persons) {
        assert(seenDistinctIds.has(did), `Missing seeded distinct_id "${did}" in persons pagination`);
      }
    },
  },
];
