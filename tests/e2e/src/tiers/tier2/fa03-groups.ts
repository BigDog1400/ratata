import {
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertNotEqual,
  assertStatus,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractGroupsPage,
  extractIngestAck,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
  waitForGroup,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const fa03GroupsTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA03-01',
    name: 'Exceeding 5 B2B group types (> 5 per project) gracefully rejected/ignored with warning while 0..4 stay intact',
    description:
      'Provisions all 5 valid B2B group types (0..4), attempts to introduce a 6th group type via $groupidentify and $groups, asserts clean rejection or warning without creating the 6th type, and confirms all 5 original groups remain intact.',
    tier: 2,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'cap-5', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa03-cap5');
      const actor = uniqueId('cap5');

      const validSpecs = [
        { type: 'company', key: 'acme', marker: 'valid_0' },
        { type: 'workspace', key: 'ws1', marker: 'valid_1' },
        { type: 'team', key: 't1', marker: 'valid_2' },
        { type: 'project', key: 'p1', marker: 'valid_3' },
        { type: 'region', key: 'us1', marker: 'valid_4' },
      ] as const;

      // 1. Fill all 5 valid group types 0..4
      await ingestBatch(
        ctx,
        proj,
        validSpecs.map((spec, idx) =>
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(40 - idx),
            properties: {
              $group_type: spec.type,
              $group_key: spec.key,
              $group_set: { slot_marker: spec.marker },
            },
          }),
        ),
        { context: 'T2-FA03-01 seed 5 valid group types' },
      );

      await pollUntil(
        async () =>
          extractGroupsPage(
            await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 }),
            'T2-FA03-01 wait for 5 groups',
          ).items,
        (items) =>
          validSpecs.every((spec) =>
            items.some((g) => g.group_type === spec.type && g.group_key === spec.key),
          ),
        {
          signal: ctx.signal,
          description: 'all 5 valid group types to persist',
          timeoutMs: 6_000,
          intervalMs: 50,
        },
      );

      // 2. Attempt 6th group type via $groupidentify
      const res6 = await ctx.http.batch(
        {
          sent_at: new Date().toISOString(),
          batch: [
            makeEvent({
              event: '$groupidentify',
              distinct_id: actor,
              timestamp: recentPastIso(15),
              properties: {
                $group_type: 'department',
                $group_key: 'finance',
                $group_set: { name: 'Finance' },
              },
            }),
          ],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(res6, [202, 400], '6th group type $groupidentify');
      if (res6.status === 202) {
        const ack6 = extractIngestAck(res6, 'T2-FA03-01 6th group type $groupidentify');
        assert(
          ack6.warnings.length >= 1,
          'exceeding 5 group types via 202 must emit a warning',
        );
      }

      // Also probe normal event carrying 6th group type in $groups
      const resEv6 = await ctx.http.batch(
        {
          sent_at: new Date().toISOString(),
          batch: [
            makeEvent({
              event: 'budget_approved',
              distinct_id: actor,
              timestamp: recentPastIso(10),
              properties: { $groups: { company: 'acme', department: 'finance' } },
            }),
          ],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(resEv6, [202, 400], 'normal event with 6th group type must not 500');

      // Flush sentinel
      const sentinel = makeEvent({
        event: 'cap5_sentinel',
        distinct_id: actor,
        timestamp: recentPastIso(2),
      });
      await ingestBatch(ctx, proj, [sentinel], { context: 'T2-FA03-01 sentinel' });
      await waitForEventUuids(ctx, proj, [sentinel.uuid]);

      // 3. Verify hard 5-type cap & preservation of 0..4
      const groups = extractGroupsPage(
        await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 }),
        'T2-FA03-01 final listGroups',
      ).items;

      assert(
        !groups.some((g) => g.group_type === 'department'),
        '6th group type "department" must NOT be created',
      );
      assertEqual(
        new Set(groups.map((g) => g.group_type)).size,
        5,
        'project must contain strictly 5 distinct group types',
      );

      for (const spec of validSpecs) {
        const found = groups.find((g) => g.group_type === spec.type && g.group_key === spec.key);
        assertDefined(found, `original group ${spec.type}:${spec.key} must remain intact`);
        assertEqual(found.properties['slot_marker'], spec.marker, `${spec.type} marker preserved`);
        if (found.group_type_index !== undefined) {
          assertInRange(found.group_type_index, 0, 4, `${spec.type} index in 0..4`);
        }
      }
    },
  },
  {
    id: 'T2-FA03-02',
    name: 'Missing/empty/whitespace $group_type or $group_key on $groupidentify leaves existing groups unchanged without 500',
    description:
      'Seeds a healthy baseline group, fires 5 malformed $groupidentify probes (missing/empty type or key and whitespace-only values), asserts clean 202/400 responses (never 500), and verifies zero bogus groups created and baseline untouched.',
    tier: 2,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa03-invalid-gid');
      const actor = uniqueId('bad_gid');

      // 1. Seed baseline group
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(30),
            properties: {
              $group_type: 'company',
              $group_key: 'baseline_co',
              $group_set: { status: 'healthy', seats: 42 },
            },
          }),
        ],
        { context: 'T2-FA03-02 seed baseline group' },
      );
      await waitForGroup(
        ctx,
        proj,
        'company',
        'baseline_co',
        (g) => g.properties['status'] === 'healthy',
      );

      // 2. Send 5 malformed $groupidentify probes
      const probes: readonly { readonly label: string; readonly props: Record<string, unknown> }[] =
        [
          { label: 'missing $group_type', props: { $group_key: 'orphan_key', $group_set: { bad: true } } },
          {
            label: 'empty $group_type',
            props: { $group_type: '', $group_key: 'empty_type', $group_set: { bad: true } },
          },
          { label: 'missing $group_key', props: { $group_type: 'company', $group_set: { bad: true } } },
          {
            label: 'empty $group_key',
            props: { $group_type: 'company', $group_key: '', $group_set: { bad: true } },
          },
          {
            label: 'whitespace-only type & key',
            props: { $group_type: '   ', $group_key: '   ', $group_set: { bad: true } },
          },
        ];

      for (const probe of probes) {
        const res = await ctx.http.batch(
          {
            sent_at: new Date().toISOString(),
            batch: [
              makeEvent({
                event: '$groupidentify',
                distinct_id: actor,
                timestamp: recentPastIso(15),
                properties: probe.props,
              }),
            ],
          },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, [202, 400], `T2-FA03-02 ${probe.label}`);
        if (res.status === 202) {
          extractIngestAck(res, `T2-FA03-02 ${probe.label}`);
        }
      }

      // 3. Flush sentinel and verify zero side effects
      const sentinel = makeEvent({
        event: 'invalid_gid_sentinel',
        distinct_id: actor,
        timestamp: recentPastIso(2),
      });
      await ingestBatch(ctx, proj, [sentinel], { context: 'T2-FA03-02 sentinel' });
      await waitForEventUuids(ctx, proj, [sentinel.uuid]);

      const groups = extractGroupsPage(
        await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 }),
        'T2-FA03-02 final listGroups',
      ).items;
      assertEqual(groups.length, 1, 'zero bogus groups created');
      const baseline = groups[0];
      assertDefined(baseline, 'baseline group exists');
      assertEqual(baseline.group_type, 'company', 'baseline group_type');
      assertEqual(baseline.group_key, 'baseline_co', 'baseline group_key');
      assertEqual(baseline.properties['status'], 'healthy', 'baseline status intact');
      assertEqual(baseline.properties['seats'], 42, 'baseline seats intact');
    },
  },
  {
    id: 'T2-FA03-03',
    name: 'Cross-project B2B group isolation (identical company:acme across Project A & Project B)',
    description:
      'Creates identical company:acme groups with distinct properties and events in two separate projects, asserts full tenant isolation on reads, then updates Project B and proves Project A remains unchanged.',
    tier: 2,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'isolation', 'multi-tenant'],
    async run(ctx) {
      const projA = await bootstrapProject(ctx, 't2-fa03-iso-a');
      const projB = await bootstrapProject(ctx, 't2-fa03-iso-b');
      assertNotEqual(projA.projectId, projB.projectId, 'distinct projects');

      const userA1 = uniqueId('ua1');
      const userA2 = uniqueId('ua2');
      const userB1 = uniqueId('ub1');

      const evA1 = makeEvent({
        event: 'invoice_created',
        distinct_id: userA1,
        timestamp: recentPastIso(25),
        properties: { $groups: { company: 'acme' } },
      });
      const evA2 = makeEvent({
        event: 'feature_enabled',
        distinct_id: userA2,
        timestamp: recentPastIso(20),
        properties: { $groups: { company: 'acme' } },
      });
      const evB1 = makeEvent({
        event: 'trial_started',
        distinct_id: userB1,
        timestamp: recentPastIso(22),
        properties: { $groups: { company: 'acme' } },
      });

      await ingestBatch(
        ctx,
        projA,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: userA1,
            timestamp: recentPastIso(30),
            properties: {
              $group_type: 'company',
              $group_key: 'acme',
              $group_set: { name: 'Acme Alpha', plan: 'enterprise', secret_a: 'only_a', seats: 500 },
            },
          }),
          evA1,
          evA2,
        ],
        { context: 'T2-FA03-03 seed Project A' },
      );

      await ingestBatch(
        ctx,
        projB,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: userB1,
            timestamp: recentPastIso(29),
            properties: {
              $group_type: 'company',
              $group_key: 'acme',
              $group_set: { name: 'Acme Beta', plan: 'free', secret_b: 'only_b', seats: 3 },
            },
          }),
          evB1,
        ],
        { context: 'T2-FA03-03 seed Project B' },
      );

      await waitForGroup(ctx, projA, 'company', 'acme', (g) => g.properties['plan'] === 'enterprise');
      await waitForGroup(ctx, projB, 'company', 'acme', (g) => g.properties['plan'] === 'free');
      const eventsA = await waitForEventUuids(ctx, projA, [evA1.uuid, evA2.uuid]);
      const eventsB = await waitForEventUuids(ctx, projB, [evB1.uuid]);

      const groupsA = extractGroupsPage(
        await ctx.http.listGroups(projA.projectId, projA.adminAuth, { limit: 20 }),
        'T2-FA03-03 groupsA',
      ).items;
      const groupsB = extractGroupsPage(
        await ctx.http.listGroups(projB.projectId, projB.adminAuth, { limit: 20 }),
        'T2-FA03-03 groupsB',
      ).items;

      assertEqual(groupsA.length, 1, 'Project A has 1 group');
      assertEqual(groupsB.length, 1, 'Project B has 1 group');
      const acmeA = groupsA[0];
      const acmeB = groupsB[0];
      assertDefined(acmeA, 'acmeA exists');
      assertDefined(acmeB, 'acmeB exists');

      assertEqual(acmeA.properties['name'], 'Acme Alpha', 'acmeA name');
      assertEqual(acmeA.properties['plan'], 'enterprise', 'acmeA plan');
      assertEqual(acmeA.properties['seats'], 500, 'acmeA seats');
      assertEqual(acmeA.properties['secret_a'], 'only_a', 'acmeA secret_a');
      assertEqual(acmeA.properties['secret_b'], undefined, 'acmeA must not leak secret_b');

      assertEqual(acmeB.properties['name'], 'Acme Beta', 'acmeB name');
      assertEqual(acmeB.properties['plan'], 'free', 'acmeB plan');
      assertEqual(acmeB.properties['seats'], 3, 'acmeB seats');
      assertEqual(acmeB.properties['secret_b'], 'only_b', 'acmeB secret_b');
      assertEqual(acmeB.properties['secret_a'], undefined, 'acmeB must not leak secret_a');

      assert(
        eventsA.allEvents.some((e) => e.event === 'invoice_created') &&
          eventsA.allEvents.some((e) => e.event === 'feature_enabled') &&
          !eventsA.allEvents.some((e) => e.event === 'trial_started' || e.distinct_id === userB1),
        'Project A events isolated from Project B',
      );
      assert(
        eventsB.allEvents.some((e) => e.event === 'trial_started') &&
          !eventsB.allEvents.some(
            (e) => e.event === 'invoice_created' || e.distinct_id === userA1,
          ),
        'Project B events isolated from Project A',
      );

      // 3. Mutate company:acme in Project B and confirm Project A is untouched
      await ingestBatch(
        ctx,
        projB,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: userB1,
            timestamp: recentPastIso(5),
            properties: {
              $group_type: 'company',
              $group_key: 'acme',
              $group_set: { plan: 'pro', seats: 25 },
            },
          }),
        ],
        { context: 'T2-FA03-03 mutate Project B' },
      );
      await waitForGroup(ctx, projB, 'company', 'acme', (g) => g.properties['plan'] === 'pro');

      const groupsAAfter = extractGroupsPage(
        await ctx.http.listGroups(projA.projectId, projA.adminAuth, { limit: 20 }),
        'T2-FA03-03 groupsA after Project B mutation',
      ).items;
      assertEqual(groupsAAfter[0]?.properties['plan'], 'enterprise', 'Project A plan unaffected');
      assertEqual(groupsAAfter[0]?.properties['seats'], 500, 'Project A seats unaffected');
    },
  },
  {
    id: 'T2-FA03-04',
    name: 'Special-character, Unicode, long & numeric-coerced (12345 -> "12345") group keys round-trip cleanly',
    description:
      'Ingests $groupidentify and product events using a Unicode/quote/symbol key, a 184-character key, and a raw JSON number key (12345), verifying exact round-trip in both GET /groups and GET /events.',
    tier: 2,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'unicode', 'coercion', 'escaping', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa03-special-keys');
      const actor = uniqueId('sp_grp');

      const specialKey = 'org/acme+co & 🚀 日本語 "quoted"';
      const longKey = `org_${'k'.repeat(180)}`;
      const numericKey = 12345;

      const evSpecial = makeEvent({
        event: 'group_key_echo',
        distinct_id: actor,
        timestamp: recentPastIso(20),
        properties: { $groups: { company: specialKey } },
      });
      const evLong = makeEvent({
        event: 'group_key_echo',
        distinct_id: actor,
        timestamp: recentPastIso(18),
        properties: { $groups: { company: longKey } },
      });
      const evNumeric = makeEvent({
        event: 'group_key_echo',
        distinct_id: actor,
        timestamp: recentPastIso(16),
        properties: { $groups: { company: numericKey } },
      });

      const { ack } = await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(30),
            properties: {
              $group_type: 'company',
              $group_key: specialKey,
              $group_set: { kind: 'special' },
            },
          }),
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(28),
            properties: {
              $group_type: 'company',
              $group_key: longKey,
              $group_set: { kind: 'long' },
            },
          }),
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(26),
            properties: {
              $group_type: 'company',
              $group_key: numericKey,
              $group_set: { kind: 'numeric' },
            },
          }),
          evSpecial,
          evLong,
          evNumeric,
        ],
        { context: 'T2-FA03-04 ingest special/long/numeric group keys' },
      );
      assertEqual(ack.accepted, 6, 'all 6 events accepted');

      const gSpecial = await waitForGroup(ctx, proj, 'company', specialKey);
      assertEqual(gSpecial.properties['kind'], 'special', 'special key group properties');

      const gLong = await waitForGroup(ctx, proj, 'company', longKey);
      assertEqual(gLong.properties['kind'], 'long', 'long key group properties');

      const gNumeric = await waitForGroup(ctx, proj, 'company', '12345');
      assertEqual(gNumeric.group_key, '12345', 'numeric group key coerced to string "12345"');
      assertEqual(gNumeric.properties['kind'], 'numeric', 'numeric key group properties');

      const { byUuid } = await waitForEventUuids(ctx, proj, [
        evSpecial.uuid,
        evLong.uuid,
        evNumeric.uuid,
      ]);
      assertEqual(
        byUuid.get(evSpecial.uuid)?.groups?.['company'],
        specialKey,
        'event special group key round-trip',
      );
      assertEqual(
        byUuid.get(evLong.uuid)?.groups?.['company'],
        longKey,
        'event long group key round-trip',
      );
      assertEqual(
        byUuid.get(evNumeric.uuid)?.groups?.['company'],
        '12345',
        'event numeric group key coerced to "12345"',
      );
    },
  },
  {
    id: 'T2-FA03-05',
    name: 'Events carrying $groups for an unidentified group key before $groupidentify ingest cleanly & associate retroactively',
    description:
      'Sends product events referencing company:late_acme before any $groupidentify exists, confirms clean ingestion and 200 on GET /groups, then sends $groupidentify later and asserts a single non-duplicated group row with updated metadata.',
    tier: 2,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'out-of-order', 'retroactive', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa03-unidentified-grp');
      const actor = uniqueId('early_usr');

      // 1. Ingest events BEFORE any $groupidentify
      const ev1 = makeEvent({
        event: 'signup_completed',
        distinct_id: actor,
        timestamp: recentPastIso(30),
        properties: { $groups: { company: 'late_acme' } },
      });
      const ev2 = makeEvent({
        event: 'project_created',
        distinct_id: actor,
        timestamp: recentPastIso(25),
        properties: { $groups: { company: 'late_acme' } },
      });

      const { ack } = await ingestBatch(ctx, proj, [ev1, ev2], {
        context: 'T2-FA03-05 pre-$groupidentify events',
      });
      assertEqual(ack.accepted, 2, 'pre-identify events accepted');
      assertEqual(ack.warnings.length, 0, 'pre-identify events emit 0 warnings');

      const { byUuid: preByUuid } = await waitForEventUuids(ctx, proj, [ev1.uuid, ev2.uuid]);
      assertEqual(preByUuid.get(ev1.uuid)?.groups?.['company'], 'late_acme', 'ev1 group key');
      assertEqual(preByUuid.get(ev2.uuid)?.groups?.['company'], 'late_acme', 'ev2 group key');

      const preGroupsRes = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 50 });
      assertStatus(preGroupsRes, 200, 'GET /groups before $groupidentify must return 200');

      // 2. Later $groupidentify arrives
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$groupidentify',
            distinct_id: actor,
            timestamp: recentPastIso(10),
            properties: {
              $group_type: 'company',
              $group_key: 'late_acme',
              $group_set: { name: 'Late Acme Corp', plan: 'scale', seats: 80 },
            },
          }),
        ],
        { context: 'T2-FA03-05 late $groupidentify' },
      );

      await waitForGroup(
        ctx,
        proj,
        'company',
        'late_acme',
        (g) => g.properties['plan'] === 'scale',
      );

      // 3. Verify single non-duplicated group record & post-identify event association
      const allGroups = extractGroupsPage(
        await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 }),
        'T2-FA03-05 post-identify listGroups',
      ).items;
      const matching = allGroups.filter(
        (g) => g.group_type === 'company' && g.group_key === 'late_acme',
      );
      assertEqual(
        matching.length,
        1,
        'no duplicate group row between auto-created placeholder and $groupidentify',
      );
      const lateGroup = matching[0];
      assertDefined(lateGroup, 'late_acme group exists');
      assertEqual(lateGroup.properties['name'], 'Late Acme Corp', 'name updated');
      assertEqual(lateGroup.properties['plan'], 'scale', 'plan updated');
      assertEqual(lateGroup.properties['seats'], 80, 'seats updated');

      const ev3 = makeEvent({
        event: 'report_viewed',
        distinct_id: actor,
        timestamp: recentPastIso(3),
        properties: { $groups: { company: 'late_acme' } },
      });
      await ingestBatch(ctx, proj, [ev3], { context: 'T2-FA03-05 post-identify event' });
      const { byUuid: allByUuid } = await waitForEventUuids(ctx, proj, [
        ev1.uuid,
        ev2.uuid,
        ev3.uuid,
      ]);
      assertEqual(allByUuid.get(ev1.uuid)?.groups?.['company'], 'late_acme', 'ev1 group intact');
      assertEqual(allByUuid.get(ev2.uuid)?.groups?.['company'], 'late_acme', 'ev2 group intact');
      assertEqual(allByUuid.get(ev3.uuid)?.groups?.['company'], 'late_acme', 'ev3 group intact');
    },
  },
];
