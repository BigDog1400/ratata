import {
  assert,
  assertEqual,
  assertIncludes,
  assertNotEqual,
  assertStatus,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractIngestAck,
  extractPersonDetail,
  extractPersonsPage,
  generateUuidV7,
  ingestBatch,
  makeEvent,
  recentPastIso,
  uniqueId,
  utcNoonIso,
  waitForEventUuids,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const ILLEGAL_DISTINCT_IDS = [
  'anonymous',
  'ANONYMOUS',
  'guest',
  'null',
  "'null'",
  'undefined',
  '[object Object]',
  'NaN',
  '0',
  'true',
  'false',
  '',
  '   ',
] as const;

export const fa02IdentityTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA02-01',
    name: 'Refuse merging two already-identified persons ($identify & $create_alias) with warning',
    description:
      'Identifies two separate users (alice and bob), attempts both $identify and $create_alias merges between them, asserts non-empty warnings on both calls, and confirms both persons stay distinct and uncorrupted after WAL flush.',
    tier: 2,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'merge-guard', 'refuse-identified', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa02-refuse-merge');
      const alice = uniqueId('alice');
      const bob = uniqueId('bob');

      // 1. Identify alice and bob independently
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: alice,
            timestamp: recentPastIso(30),
            properties: { $set: { owner: 'alice', tier: 'pro' } },
          }),
          makeEvent({
            event: '$identify',
            distinct_id: bob,
            timestamp: recentPastIso(28),
            properties: { $set: { owner: 'bob', tier: 'starter' } },
          }),
        ],
        { context: 'T2-FA02-01 seed alice & bob' },
      );

      const aliceBefore = await waitForPerson(
        ctx,
        proj,
        alice,
        (p) => p.is_identified && p.properties['owner'] === 'alice',
      );
      const bobBefore = await waitForPerson(
        ctx,
        proj,
        bob,
        (p) => p.is_identified && p.properties['owner'] === 'bob',
      );
      assertNotEqual(aliceBefore.id, bobBefore.id, 'alice and bob must start as separate persons');

      // 2. Attempt $identify merging bob into alice
      const evBadIdentify = makeEvent({
        event: '$identify',
        distinct_id: alice,
        timestamp: recentPastIso(15),
        properties: { $anon_distinct_id: bob, $set: { attempted_merge: true } },
      });
      const { ack: ack1 } = await ingestBatch(ctx, proj, [evBadIdentify], {
        context: 'T2-FA02-01 $identify two identified persons',
      });
      assert(
        ack1.warnings.length >= 1 && ack1.warnings.some((w) => w.trim().length > 0),
        `merging two already-identified persons via $identify must emit a warning, got ${JSON.stringify(ack1.warnings)}`,
      );
      await waitForEventUuids(ctx, proj, [evBadIdentify.uuid]);

      // 3. Attempt $create_alias aliasing bob onto alice
      const evBadAlias = makeEvent({
        event: '$create_alias',
        distinct_id: alice,
        timestamp: recentPastIso(10),
        properties: { alias: bob },
      });
      const { ack: ack2 } = await ingestBatch(ctx, proj, [evBadAlias], {
        context: 'T2-FA02-01 $create_alias two identified persons',
      });
      assert(
        ack2.warnings.length >= 1 && ack2.warnings.some((w) => w.trim().length > 0),
        `aliasing two already-identified persons via $create_alias must emit a warning, got ${JSON.stringify(ack2.warnings)}`,
      );
      await waitForEventUuids(ctx, proj, [evBadAlias.uuid]);

      // 4. Flush sentinel and verify strict separation
      const sentinel = makeEvent({
        event: 'heartbeat',
        distinct_id: bob,
        timestamp: recentPastIso(2),
      });
      await ingestBatch(ctx, proj, [sentinel], { context: 'T2-FA02-01 sentinel' });
      await waitForEventUuids(ctx, proj, [sentinel.uuid]);

      const personsPage = extractPersonsPage(
        await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 }),
        'T2-FA02-01 listPersons',
      );
      assertEqual(personsPage.items.length, 2, 'must remain exactly 2 separate persons');

      const aliceAfter = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, aliceBefore.id, proj.adminAuth),
        'T2-FA02-01 aliceAfter',
      );
      const bobAfter = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, bobBefore.id, proj.adminAuth),
        'T2-FA02-01 bobAfter',
      );

      assertEqual(aliceAfter.id, aliceBefore.id, 'alice person ID unchanged');
      assertEqual(bobAfter.id, bobBefore.id, 'bob person ID unchanged');
      assertNotEqual(aliceAfter.id, bobAfter.id, 'alice and bob remain distinct');
      assertEqual(aliceAfter.is_identified, true, 'alice still identified');
      assertEqual(bobAfter.is_identified, true, 'bob still identified');
      assertIncludes(aliceAfter.distinct_ids, alice, 'alice retains own distinct_id');
      assert(!aliceAfter.distinct_ids.includes(bob), 'alice must NOT absorb bob distinct_id');
      assertIncludes(bobAfter.distinct_ids, bob, 'bob retains own distinct_id');
      assert(!bobAfter.distinct_ids.includes(alice), 'bob must NOT absorb alice distinct_id');
      assertEqual(bobAfter.properties['owner'], 'bob', 'bob owner prop intact');
      assertEqual(bobAfter.properties['tier'], 'starter', 'bob tier prop intact');
    },
  },
  {
    id: 'T2-FA02-02',
    name: 'PostHog illegal distinct_id blocklist prevents merges & protects legitimate users',
    description:
      'Probes all canonical illegal distinct_ids (anonymous, guest, null, quoted/case variants, undefined, [object Object], NaN, 0, true, false, empty/whitespace) across $identify and $create_alias, asserting warnings/rejections and zero transitive merge or pollution of legitimate users.',
    tier: 2,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'blocklist', 'security', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa02-blocklist');
      const legitA = uniqueId('legit_a');
      const legitB = uniqueId('legit_b');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: legitA,
            timestamp: recentPastIso(40),
            properties: { $set: { label: 'legit_a' } },
          }),
          makeEvent({
            event: '$identify',
            distinct_id: legitB,
            timestamp: recentPastIso(38),
            properties: { $set: { label: 'legit_b' } },
          }),
        ],
        { context: 'T2-FA02-02 seed legitimate users' },
      );

      const personA = await waitForPerson(
        ctx,
        proj,
        legitA,
        (p) => p.is_identified && p.properties['label'] === 'legit_a',
      );
      const personB = await waitForPerson(
        ctx,
        proj,
        legitB,
        (p) => p.is_identified && p.properties['label'] === 'legit_b',
      );
      assertNotEqual(personA.id, personB.id, 'legitA and legitB are separate persons');

      // 1. Probe every illegal ID as $anon_distinct_id on legitA
      for (const badId of ILLEGAL_DISTINCT_IDS) {
        const res = await ctx.http.batch(
          {
            sent_at: new Date().toISOString(),
            batch: [
              makeEvent({
                event: '$identify',
                distinct_id: legitA,
                timestamp: recentPastIso(20),
                properties: { $anon_distinct_id: badId },
              }),
            ],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, [202, 400], `illegal $anon_distinct_id=${JSON.stringify(badId)}`);
        if (res.status === 202) {
          const ack = extractIngestAck(res, `illegal $anon_distinct_id=${JSON.stringify(badId)}`);
          assert(
            ack.warnings.length >= 1,
            `illegal $anon_distinct_id=${JSON.stringify(badId)} accepted as 202 must emit warning`,
          );
        }
      }

      // 2. Cross-user transitive hijack probes & illegal primary/alias/capture probes
      const extraProbes: readonly {
        readonly label: string;
        readonly event: Record<string, unknown>;
      }[] = [
        {
          label: 'transitive legitB <- anonymous',
          event: makeEvent({
            event: '$identify',
            distinct_id: legitB,
            timestamp: recentPastIso(15),
            properties: { $anon_distinct_id: 'anonymous' },
          }),
        },
        {
          label: 'illegal primary anonymous <- legitB',
          event: makeEvent({
            event: '$identify',
            distinct_id: 'anonymous',
            timestamp: recentPastIso(14),
            properties: { $anon_distinct_id: legitB },
          }),
        },
        {
          label: 'alias legitA -> guest',
          event: makeEvent({
            event: '$create_alias',
            distinct_id: legitA,
            timestamp: recentPastIso(13),
            properties: { alias: 'guest' },
          }),
        },
        {
          label: 'capture empty distinct_id',
          event: {
            uuid: generateUuidV7(),
            event: 'empty_did_probe',
            distinct_id: '',
            timestamp: recentPastIso(12),
            properties: {},
          },
        },
        {
          label: 'capture whitespace distinct_id',
          event: {
            uuid: generateUuidV7(),
            event: 'ws_did_probe',
            distinct_id: '   ',
            timestamp: recentPastIso(11),
            properties: {},
          },
        },
      ];

      for (const probe of extraProbes) {
        const res = await ctx.http.batch(
          { sent_at: new Date().toISOString(), batch: [probe.event] },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, [202, 400], probe.label);
        if (res.status === 202) {
          const ack = extractIngestAck(res, probe.label);
          assert(
            ack.warnings.length >= 1,
            `${probe.label} accepted as 202 must emit warning`,
          );
        }
      }

      // 3. Flush sentinels and verify zero corruption / zero transitive merge
      const sentA = makeEvent({ event: 'sentinel_a', distinct_id: legitA, timestamp: recentPastIso(2) });
      const sentB = makeEvent({ event: 'sentinel_b', distinct_id: legitB, timestamp: recentPastIso(1) });
      await ingestBatch(ctx, proj, [sentA, sentB], { context: 'T2-FA02-02 sentinels' });
      await waitForEventUuids(ctx, proj, [sentA.uuid, sentB.uuid]);

      const legitAAfter = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, personA.id, proj.adminAuth),
        'T2-FA02-02 legitAAfter',
      );
      const legitBAfter = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, personB.id, proj.adminAuth),
        'T2-FA02-02 legitBAfter',
      );

      assertNotEqual(legitAAfter.id, legitBAfter.id, 'legitA and legitB must NEVER merge transitively');
      assertEqual(legitAAfter.properties['label'], 'legit_a', 'legitA properties intact');
      assertEqual(legitBAfter.properties['label'], 'legit_b', 'legitB properties intact');
      assert(!legitAAfter.distinct_ids.includes(legitB), 'legitA must not contain legitB');
      assert(!legitBAfter.distinct_ids.includes(legitA), 'legitB must not contain legitA');

      for (const badId of ILLEGAL_DISTINCT_IDS) {
        assert(
          !legitAAfter.distinct_ids.includes(badId),
          `legitA distinct_ids must not include illegal ID ${JSON.stringify(badId)}`,
        );
        assert(
          !legitBAfter.distinct_ids.includes(badId),
          `legitB distinct_ids must not include illegal ID ${JSON.stringify(badId)}`,
        );
      }
    },
  },
  {
    id: 'T2-FA02-03',
    name: '$identify merge property precedence (primary wins $set, earliest created_at wins $initial_* write-once keys)',
    description:
      'Creates an anonymous person first and an identified primary person second with strictly separated timestamps and wall-clock created_at, then merges via $identify, asserting primary wins conflicting $set keys, earliest created_at wins conflicting $initial_* write-once keys per docs/protocol.md § 2.5, and disjoint properties from both survive.',
    tier: 2,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'merge-precedence', 'set', 'set-once', 'initial-props'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa02-precedence');
      const anonId = `anon_${generateUuidV7()}`;
      const identifiedId = uniqueId('pro_usr');

      // 1. Create anonymous person FIRST (utcNoonIso(2) + committed before primary so anon.created_at < primary.created_at)
      const evAnon = makeEvent({
        event: '$pageview',
        distinct_id: anonId,
        timestamp: utcNoonIso(2),
        properties: {
          utm_source: 'organic_anon',
          $referrer: 'https://anon.example.test',
          $set: { plan: 'anon_tier', theme: 'dark', anon_only: 'from_anon' },
          $set_once: {
            $initial_utm_source: 'organic_anon',
            $initial_referrer: 'https://anon.example.test',
            first_channel: 'organic',
          },
        },
      });
      await ingestBatch(ctx, proj, [evAnon], { context: 'T2-FA02-03 create anon' });
      await waitForEventUuids(ctx, proj, [evAnon.uuid]);
      const anonPerson = await waitForPerson(
        ctx,
        proj,
        anonId,
        (p) => p.is_identified === false && p.properties['plan'] === 'anon_tier',
      );

      // Ensure strict >= 1s wall-clock separation in case persons.created_at uses 1-second granularity
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve();
        }, 1_050);
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      });

      // 2. Create primary identified person SECOND (strictly later utcNoonIso(1) + strictly later wall-clock created_at)
      const evPrimary = makeEvent({
        event: '$identify',
        distinct_id: identifiedId,
        timestamp: utcNoonIso(1),
        properties: {
          utm_source: 'paid_primary',
          $referrer: 'https://primary.example.test',
          $set: { plan: 'pro', role: 'admin' },
          $set_once: {
            $initial_utm_source: 'paid_primary',
            $initial_referrer: 'https://primary.example.test',
            primary_once: 'from_primary',
          },
        },
      });
      await ingestBatch(ctx, proj, [evPrimary], { context: 'T2-FA02-03 create primary' });
      await waitForEventUuids(ctx, proj, [evPrimary.uuid]);
      const primaryPerson = await waitForPerson(
        ctx,
        proj,
        identifiedId,
        (p) => p.is_identified === true && p.properties['plan'] === 'pro',
      );
      assertNotEqual(anonPerson.id, primaryPerson.id, 'pre-merge persons must be distinct');

      // 3. Merge anonymous person into primary via $identify
      const evMerge = makeEvent({
        event: '$identify',
        distinct_id: identifiedId,
        timestamp: recentPastIso(10),
        properties: { $anon_distinct_id: anonId },
      });
      const { ack } = await ingestBatch(ctx, proj, [evMerge], {
        context: 'T2-FA02-03 merge anon into primary',
      });
      assertEqual(ack.accepted, 1, 'merge event accepted');
      assertEqual(ack.warnings.length, 0, 'valid anon->primary merge must produce 0 warnings');

      const merged = await waitForPerson(ctx, proj, identifiedId, (p) =>
        p.distinct_ids.includes(anonId),
      );
      const detail = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, merged.id, proj.adminAuth),
        'T2-FA02-03 merged person detail',
      );

      const allPersons = extractPersonsPage(
        await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 20 }),
        'T2-FA02-03 listPersons',
      );
      assertEqual(allPersons.items.length, 1, 'exactly 1 merged person after $identify');
      assertEqual(detail.is_identified, true, 'merged person is_identified=true');
      assertIncludes(detail.distinct_ids, identifiedId, 'primary distinct_id preserved');
      assertIncludes(detail.distinct_ids, anonId, 'anon distinct_id attached');

      // Conflict & merge precedence assertions per docs/protocol.md § 2.5
      assertEqual(detail.properties['plan'], 'pro', 'primary wins $set conflict');
      assertEqual(detail.properties['role'], 'admin', 'primary disjoint $set preserved');
      assertEqual(detail.properties['theme'], 'dark', 'anon disjoint $set preserved');
      assertEqual(detail.properties['anon_only'], 'from_anon', 'anon_only preserved');
      assertEqual(
        detail.properties['$initial_utm_source'],
        'organic_anon',
        'earliest created_at person wins $initial_utm_source write-once conflict',
      );
      assertEqual(
        detail.properties['$initial_referrer'],
        'https://anon.example.test',
        'earliest created_at person wins $initial_referrer write-once conflict',
      );
      assertEqual(
        detail.properties['first_channel'],
        'organic',
        'anon disjoint $set_once preserved',
      );
      assertEqual(
        detail.properties['primary_once'],
        'from_primary',
        'primary disjoint $set_once preserved',
      );
    },
  },
  {
    id: 'T2-FA02-04',
    name: 'Self-identify, self-alias & duplicate $identify / $create_alias idempotency',
    description:
      'Sends self-identify, self-alias, and repeated duplicate $identify and $create_alias events with distinct UUIDs, verifying a single person row, deduplicated distinct_ids, intact properties, and zero server errors.',
    tier: 2,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'idempotency', 'self-alias', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa02-idem');
      const u1 = uniqueId('idem_u1');
      const alias1 = uniqueId('idem_alias');

      // 1. Initial identify
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: u1,
            timestamp: recentPastIso(40),
            properties: { $set: { plan: 'pro', seat_count: 5 }, $set_once: { origin: 'web' } },
          }),
        ],
        { context: 'T2-FA02-04 initial identify' },
      );
      const personBefore = await waitForPerson(
        ctx,
        proj,
        u1,
        (p) => p.is_identified && p.properties['plan'] === 'pro',
      );

      // 2. Self-identify & self-alias
      const selfEvents = [
        makeEvent({
          event: '$identify',
          distinct_id: u1,
          timestamp: recentPastIso(25),
          properties: { $anon_distinct_id: u1 },
        }),
        makeEvent({
          event: '$create_alias',
          distinct_id: u1,
          timestamp: recentPastIso(20),
          properties: { alias: u1 },
        }),
      ];
      await ingestBatch(ctx, proj, selfEvents, { context: 'T2-FA02-04 self-identify & self-alias' });
      await waitForEventUuids(
        ctx,
        proj,
        selfEvents.map((e) => e.uuid),
      );

      // 3. Duplicate $identify (3x) + initial $create_alias(u1, alias1)
      const dupBatch1 = [
        makeEvent({ event: '$identify', distinct_id: u1, timestamp: recentPastIso(18) }),
        makeEvent({ event: '$identify', distinct_id: u1, timestamp: recentPastIso(17) }),
        makeEvent({ event: '$identify', distinct_id: u1, timestamp: recentPastIso(16) }),
        makeEvent({
          event: '$create_alias',
          distinct_id: u1,
          timestamp: recentPastIso(15),
          properties: { alias: alias1 },
        }),
      ];
      await ingestBatch(ctx, proj, dupBatch1, { context: 'T2-FA02-04 dup identify + alias1' });
      await waitForPerson(ctx, proj, u1, (p) => p.distinct_ids.includes(alias1));

      // 4. Duplicate $create_alias(u1, alias1) (2x more) + sentinel
      const dupBatch2 = [
        makeEvent({
          event: '$create_alias',
          distinct_id: u1,
          timestamp: recentPastIso(10),
          properties: { alias: alias1 },
        }),
        makeEvent({
          event: '$create_alias',
          distinct_id: u1,
          timestamp: recentPastIso(8),
          properties: { alias: alias1 },
        }),
        makeEvent({
          event: 'idem_sentinel',
          distinct_id: u1,
          timestamp: recentPastIso(2),
        }),
      ];
      await ingestBatch(ctx, proj, dupBatch2, { context: 'T2-FA02-04 duplicate alias + sentinel' });
      await waitForEventUuids(
        ctx,
        proj,
        dupBatch2.map((e) => e.uuid),
      );

      // 5. Verify exactly 1 person with deduplicated distinct_ids & intact properties
      const listPage = extractPersonsPage(
        await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 20 }),
        'T2-FA02-04 listPersons',
      );
      assertEqual(listPage.items.length, 1, 'zero duplicate person rows');

      const detail = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, personBefore.id, proj.adminAuth),
        'T2-FA02-04 person detail',
      );
      assertEqual(detail.id, personBefore.id, 'person ID preserved');
      assertEqual(detail.is_identified, true, 'still identified');
      assertIncludes(detail.distinct_ids, u1, 'contains u1');
      assertIncludes(detail.distinct_ids, alias1, 'contains alias1');
      assertEqual(
        new Set(detail.distinct_ids).size,
        detail.distinct_ids.length,
        'distinct_ids must contain no duplicates',
      );
      assertEqual(detail.distinct_ids.length, 2, 'exactly u1 and alias1 in distinct_ids');
      assertEqual(detail.properties['plan'], 'pro', 'plan intact');
      assertEqual(detail.properties['seat_count'], 5, 'seat_count intact');
      assertEqual(detail.properties['origin'], 'web', 'origin intact');
    },
  },
  {
    id: 'T2-FA02-05',
    name: 'Empty/no-op $set/$set_once & same-event $set vs $set_once key collision precedence',
    description:
      'Verifies empty {} and omitted $set/$set_once objects leave existing properties untouched, and when both $set and $set_once specify the same key in a single event, $set takes precedence over $set_once while non-colliding $set_once keys still apply.',
    tier: 2,
    featureArea: 'FA-02',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['identity', 'properties', 'set', 'set-once', 'collision'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa02-prop-collide');
      const userId = uniqueId('prop_edge');

      // 1. Baseline person properties
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: userId,
            timestamp: recentPastIso(35),
            properties: {
              $set: { tier: 'starter', keep_me: 'intact' },
              $set_once: { initial_tag: 'v1' },
            },
          }),
        ],
        { context: 'T2-FA02-05 baseline' },
      );
      const person = await waitForPerson(
        ctx,
        proj,
        userId,
        (p) => p.properties['tier'] === 'starter',
      );

      // 2. Empty & omitted no-ops
      const noopEvents = [
        makeEvent({
          event: 'noop_empty_objs',
          distinct_id: userId,
          timestamp: recentPastIso(20),
          properties: { $set: {}, $set_once: {} },
        }),
        makeEvent({
          event: 'noop_omitted',
          distinct_id: userId,
          timestamp: recentPastIso(18),
          properties: {},
        }),
      ];
      const { ack: noopAck } = await ingestBatch(ctx, proj, noopEvents, {
        context: 'T2-FA02-05 no-ops',
      });
      assertEqual(noopAck.accepted, 2, 'no-op events accepted');
      assertEqual(noopAck.warnings.length, 0, 'no-op events produce 0 warnings');
      await waitForEventUuids(
        ctx,
        proj,
        noopEvents.map((e) => e.uuid),
      );

      const afterNoop = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, person.id, proj.adminAuth),
        'T2-FA02-05 afterNoop',
      );
      assertEqual(afterNoop.properties['tier'], 'starter', 'tier preserved after no-ops');
      assertEqual(afterNoop.properties['keep_me'], 'intact', 'keep_me preserved after no-ops');
      assertEqual(afterNoop.properties['initial_tag'], 'v1', 'initial_tag preserved after no-ops');

      // 3. Same-event $set vs $set_once key collision
      const evCollide = makeEvent({
        event: 'prop_collision',
        distinct_id: userId,
        timestamp: recentPastIso(10),
        properties: {
          $set: {
            collide_new: 'from_set',
            tier: 'enterprise',
            initial_tag: 'set_wins_over_old_once',
          },
          $set_once: {
            collide_new: 'from_set_once',
            tier: 'ignored_once',
            initial_tag: 'ignored_once_2',
            fresh_once: 'once_only_val',
          },
        },
      });
      const { ack: collideAck } = await ingestBatch(ctx, proj, [evCollide], {
        context: 'T2-FA02-05 collision event',
      });
      assertEqual(collideAck.accepted, 1, 'collision event accepted');
      await waitForEventUuids(ctx, proj, [evCollide.uuid]);
      await waitForPerson(ctx, proj, userId, (p) => p.properties['tier'] === 'enterprise');

      const detail = extractPersonDetail(
        await ctx.http.getPerson(proj.projectId, person.id, proj.adminAuth),
        'T2-FA02-05 after collision',
      );
      assertEqual(
        detail.properties['collide_new'],
        'from_set',
        '$set wins over $set_once on same-event new-key collision',
      );
      assertEqual(
        detail.properties['tier'],
        'enterprise',
        '$set wins over $set_once on existing key',
      );
      assertEqual(
        detail.properties['initial_tag'],
        'set_wins_over_old_once',
        '$set overwrites prior $set_once key',
      );
      assertEqual(
        detail.properties['fresh_once'],
        'once_only_val',
        'non-colliding $set_once still applies',
      );
      assertEqual(
        detail.properties['keep_me'],
        'intact',
        'unmentioned existing property preserved',
      );
    },
  },
];
