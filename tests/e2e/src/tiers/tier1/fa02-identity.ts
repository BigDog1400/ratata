import {
  assert,
  assertDefined,
  assertEqual,
  assertIncludes,
  assertNotEqual,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractEventsPage,
  extractPersonDetail,
  extractPersonsPage,
  generateUuidV7,
  ingestBatch,
  makeEvent,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const fa02IdentityTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA02-01',
    name: 'Anonymous capture auto-creates person (is_identified: false) & distinct_id mapping',
    description:
      'Captures multiple events for an anonymous distinct_id and verifies exactly one unidentified person record is created and retrievable via Person detail API.',
    tier: 1,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'anonymous', 'persons'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa02-anon');
      const anonId = `anon_${generateUuidV7()}`;

      const ev1 = makeEvent({ event: '$pageview', distinct_id: anonId, seq: 1 });
      const ev2 = makeEvent({ event: 'docs_viewed', distinct_id: anonId, seq: 2 });
      const { ack } = await ingestBatch(ctx, proj, [ev1, ev2], {
        context: 'T1-FA02-01 anonymous events',
      });
      assertEqual(ack.accepted, 2, 'anonymous events accepted');

      await waitForEventUuids(ctx, proj, [ev1.uuid, ev2.uuid]);
      const person = await waitForPerson(ctx, proj, anonId);
      const detailRes = await ctx.http.getPerson(proj.projectId, person.id, proj.adminAuth);
      const detail = extractPersonDetail(detailRes, 'T1-FA02-01 getPerson');

      assertEqual(detail.id, person.id, 'person detail id matches list');
      assertEqual(detail.is_identified, false, 'anonymous person must have is_identified=false');
      assertIncludes(detail.distinct_ids, anonId, 'person distinct_ids includes anonId');

      const listRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 });
      const page = extractPersonsPage(listRes, 'T1-FA02-01 listPersons');
      assertEqual(page.items.length, 1, 'no duplicate persons created for same anonId');
    },
  },
  {
    id: 'T1-FA02-02',
    name: '$identify links $anon_distinct_id to authenticated user & preserves prior events',
    description:
      'Sends anonymous events, links them via $identify with $anon_distinct_id, and asserts unified person record (is_identified: true), preserved $set_once, and complete event history.',
    tier: 1,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'identify', 'merge'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa02-identify');
      const anonId = `anon_${generateUuidV7()}`;
      const authUserId = uniqueId('auth_user');
      const email = `${authUserId}@acme.test`;

      // Phase 1: anonymous history
      const evAnon1 = makeEvent({
        event: '$pageview',
        distinct_id: anonId,
        timestamp: recentPastIso(30),
        properties: { $set_once: { signup_channel: 'seo' } },
      });
      const evAnon2 = makeEvent({
        event: 'pricing_viewed',
        distinct_id: anonId,
        timestamp: recentPastIso(25),
      });
      await ingestBatch(ctx, proj, [evAnon1, evAnon2], { context: 'T1-FA02-02 phase 1 anon' });
      await waitForEventUuids(ctx, proj, [evAnon1.uuid, evAnon2.uuid]);
      const anonPerson = await waitForPerson(ctx, proj, anonId);
      assertEqual(anonPerson.is_identified, false, 'pre-identify person must be unidentified');

      // Phase 2: $identify linking anonId -> authUserId
      const evIdentify = makeEvent({
        event: '$identify',
        distinct_id: authUserId,
        timestamp: recentPastIso(15),
        properties: {
          $anon_distinct_id: anonId,
          $set: { email, plan: 'pro' },
          $set_once: { signup_channel: 'paid_ignored' },
        },
      });
      // Phase 3: post-identify event
      const evPost = makeEvent({
        event: 'dashboard_opened',
        distinct_id: authUserId,
        timestamp: recentPastIso(10),
      });
      await ingestBatch(ctx, proj, [evIdentify, evPost], {
        context: 'T1-FA02-02 identify & post event',
      });
      await waitForEventUuids(ctx, proj, [evAnon1.uuid, evAnon2.uuid, evIdentify.uuid, evPost.uuid]);

      const merged = await waitForPerson(
        ctx,
        proj,
        authUserId,
        (p) => p.is_identified && p.distinct_ids.includes(anonId),
      );
      const detailRes = await ctx.http.getPerson(proj.projectId, merged.id, proj.adminAuth);
      const detail = extractPersonDetail(detailRes, 'T1-FA02-02 getPerson');

      assertEqual(detail.is_identified, true, 'identified person must have is_identified=true');
      assertIncludes(detail.distinct_ids, authUserId, 'merged distinct_ids includes authUserId');
      assertIncludes(detail.distinct_ids, anonId, 'merged distinct_ids includes anonId');
      assertEqual(detail.properties['email'], email, 'merged email property');
      assertEqual(detail.properties['plan'], 'pro', 'merged plan property');
      assertEqual(
        detail.properties['signup_channel'],
        'seo',
        'earliest $set_once signup_channel preserved across merge',
      );

      const personsRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 });
      const personsPage = extractPersonsPage(personsRes, 'T1-FA02-02 listPersons');
      assertEqual(personsPage.items.length, 1, 'isolated project must have exactly 1 merged person');

      const personEventsRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        person_id: detail.id,
        limit: 50,
      });
      const personEventsPage = extractEventsPage(personEventsRes, 'T1-FA02-02 person events');
      const returnedUuids = new Set(personEventsPage.items.map((e) => e.uuid));
      for (const expectedUuid of [evAnon1.uuid, evAnon2.uuid, evIdentify.uuid, evPost.uuid]) {
        assert(
          returnedUuids.has(expectedUuid),
          `Expected unified person_id="${detail.id}" events to include ${expectedUuid}`,
        );
      }
      for (const ev of personEventsPage.items) {
        if (ev.person_id !== undefined) {
          assertEqual(ev.person_id, detail.id, 'event person_id matches unified person');
        }
      }
    },
  },
  {
    id: 'T1-FA02-03',
    name: '$create_alias attaches secondary alias to existing person in Person detail API',
    description:
      'Identifies a primary user, links a secondary alias via $create_alias, sends an event on the alias, and verifies both distinct_ids belong to the single unchanged person record.',
    tier: 1,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'alias', 'persons'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa02-alias');
      const primaryId = uniqueId('primary');
      const aliasId = uniqueId('stripe_cus');

      const evIdentify = makeEvent({
        event: '$identify',
        distinct_id: primaryId,
        timestamp: recentPastIso(25),
        properties: { $set: { role: 'founder' } },
      });
      await ingestBatch(ctx, proj, [evIdentify], { context: 'T1-FA02-03 identify' });
      const personBefore = await waitForPerson(ctx, proj, primaryId, (p) => p.is_identified);

      const evAlias = makeEvent({
        event: '$create_alias',
        distinct_id: primaryId,
        timestamp: recentPastIso(15),
        properties: { alias: aliasId },
      });
      const evInvoice = makeEvent({
        event: 'invoice_paid',
        distinct_id: aliasId,
        timestamp: recentPastIso(10),
        properties: { amount_usd: 99 },
      });
      await ingestBatch(ctx, proj, [evAlias, evInvoice], { context: 'T1-FA02-03 create_alias' });
      await waitForEventUuids(ctx, proj, [evIdentify.uuid, evAlias.uuid, evInvoice.uuid]);

      await waitForPerson(ctx, proj, primaryId, (p) => p.distinct_ids.includes(aliasId));
      const detailRes = await ctx.http.getPerson(proj.projectId, personBefore.id, proj.adminAuth);
      const personAfter = extractPersonDetail(detailRes, 'T1-FA02-03 getPerson after alias');

      assertEqual(personAfter.id, personBefore.id, 'person id must remain unchanged after alias');
      assertIncludes(personAfter.distinct_ids, primaryId, 'distinct_ids includes primaryId');
      assertIncludes(personAfter.distinct_ids, aliasId, 'distinct_ids includes aliasId');
      assertEqual(personAfter.properties['role'], 'founder', 'existing person properties preserved');

      const listRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 });
      const page = extractPersonsPage(listRes, 'T1-FA02-03 listPersons');
      assertEqual(page.items.length, 1, 'alias must not create a second person');
    },
  },
  {
    id: 'T1-FA02-04',
    name: '$set overwrites mutable properties while $set_once preserves earliest values',
    description:
      'Sends two sequential events with $set and $set_once payloads and verifies mutable properties overwrite cleanly, untouched properties remain, and $set_once is strictly write-once.',
    tier: 1,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'person-properties', 'set', 'set-once'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa02-props');
      const userId = uniqueId('prop_user');

      const ev1 = makeEvent({
        event: 'account_created',
        distinct_id: userId,
        timestamp: recentPastIso(30),
        properties: {
          $set: { plan: 'free', seats: 1, region: 'us-east' },
          $set_once: { initial_plan: 'free', first_campaign: 'launch_2026' },
        },
      });
      await ingestBatch(ctx, proj, [ev1], { context: 'T1-FA02-04 initial props' });
      await waitForEventUuids(ctx, proj, [ev1.uuid]);
      await waitForPerson(ctx, proj, userId, (p) => p.properties['plan'] === 'free');

      const ev2 = makeEvent({
        event: 'plan_upgraded',
        distinct_id: userId,
        timestamp: recentPastIso(10),
        properties: {
          $set: { plan: 'enterprise', seats: 50 },
          $set_once: {
            initial_plan: 'enterprise',
            first_campaign: 'retarget_2026',
            first_upgrade_tier: 'enterprise',
          },
        },
      });
      await ingestBatch(ctx, proj, [ev2], { context: 'T1-FA02-04 updated props' });
      await waitForEventUuids(ctx, proj, [ev1.uuid, ev2.uuid]);

      const person = await waitForPerson(
        ctx,
        proj,
        userId,
        (p) => p.properties['plan'] === 'enterprise',
      );
      const detailRes = await ctx.http.getPerson(proj.projectId, person.id, proj.adminAuth);
      const detail = extractPersonDetail(detailRes, 'T1-FA02-04 getPerson');

      assertEqual(detail.properties['plan'], 'enterprise', '$set overwrote plan');
      assertEqual(detail.properties['seats'], 50, '$set overwrote seats');
      assertEqual(detail.properties['region'], 'us-east', 'unmentioned property preserved');
      assertEqual(detail.properties['initial_plan'], 'free', '$set_once preserved initial_plan');
      assertEqual(
        detail.properties['first_campaign'],
        'launch_2026',
        '$set_once preserved first_campaign',
      );
      assertEqual(
        detail.properties['first_upgrade_tier'],
        'enterprise',
        '$set_once populated previously absent key',
      );
    },
  },
  {
    id: 'T1-FA02-05',
    name: '$session_id + $window_id attachment & post-reset() clean anonymous isolation',
    description:
      'Verifies multi-tab $session_id/$window_id tracking on an identified user and verifies a fresh post-reset anonymous distinct_id creates an isolated unidentified person with zero bleed.',
    tier: 1,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'session', 'window', 'reset-isolation'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa02-session');
      const userA = uniqueId('alice');
      const anonAfterReset = `anon_reset_${generateUuidV7()}`;
      const sessionA = generateUuidV7();
      const windowA1 = generateUuidV7();
      const windowA2 = generateUuidV7();
      const sessionB = generateUuidV7();
      const windowB = generateUuidV7();

      const evIdentify = makeEvent({
        event: '$identify',
        distinct_id: userA,
        timestamp: recentPastIso(30),
        properties: { $set: { account: 'alice' } },
      });
      const evA1 = makeEvent({
        event: '$pageview',
        distinct_id: userA,
        timestamp: recentPastIso(25),
        properties: { $session_id: sessionA, $window_id: windowA1 },
      });
      const evA2 = makeEvent({
        event: 'settings_saved',
        distinct_id: userA,
        timestamp: recentPastIso(20),
        properties: { $session_id: sessionA, $window_id: windowA2 },
      });
      await ingestBatch(ctx, proj, [evIdentify, evA1, evA2], {
        context: 'T1-FA02-05 session A',
      });
      await waitForEventUuids(ctx, proj, [evIdentify.uuid, evA1.uuid, evA2.uuid]);

      const evB1 = makeEvent({
        event: '$pageview',
        distinct_id: anonAfterReset,
        timestamp: recentPastIso(10),
        properties: { $session_id: sessionB, $window_id: windowB },
      });
      await ingestBatch(ctx, proj, [evB1], { context: 'T1-FA02-05 post-reset session B' });

      const { byUuid } = await waitForEventUuids(ctx, proj, [
        evIdentify.uuid,
        evA1.uuid,
        evA2.uuid,
        evB1.uuid,
      ]);
      const personA = await waitForPerson(ctx, proj, userA, (p) => p.is_identified);
      const personB = await waitForPerson(ctx, proj, anonAfterReset);

      const personsRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 });
      const personsPage = extractPersonsPage(personsRes, 'T1-FA02-05 listPersons');
      assertEqual(personsPage.items.length, 2, 'project must have exactly 2 isolated persons');
      assertNotEqual(personA.id, personB.id, 'post-reset person must have distinct person id');

      assertEqual(personA.is_identified, true, 'personA is identified');
      assertEqual(personA.properties['account'], 'alice', 'personA account prop');
      assert(
        !personA.distinct_ids.includes(anonAfterReset),
        'personA must not contain post-reset anon distinct_id',
      );

      assertEqual(personB.is_identified, false, 'post-reset personB must be unidentified');
      assertIncludes(personB.distinct_ids, anonAfterReset, 'personB distinct_ids includes anon');
      assert(!personB.distinct_ids.includes(userA), 'personB must not contain userA');
      assertEqual(
        personB.properties['account'],
        undefined,
        'personB must not inherit personA properties',
      );

      const rowA1 = byUuid.get(evA1.uuid);
      const rowA2 = byUuid.get(evA2.uuid);
      const rowB1 = byUuid.get(evB1.uuid);
      assertDefined(rowA1, 'rowA1 persisted');
      assertDefined(rowA2, 'rowA2 persisted');
      assertDefined(rowB1, 'rowB1 persisted');

      assertEqual(rowA1.session_id, sessionA, 'evA1 $session_id');
      assertEqual(rowA1.window_id, windowA1, 'evA1 $window_id');
      assertEqual(rowA2.session_id, sessionA, 'evA2 shares $session_id');
      assertEqual(rowA2.window_id, windowA2, 'evA2 has distinct $window_id');
      assertEqual(rowB1.session_id, sessionB, 'evB1 has fresh $session_id');
      assertEqual(rowB1.window_id, windowB, 'evB1 has fresh $window_id');
    },
  },
];
