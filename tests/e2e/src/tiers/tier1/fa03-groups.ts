import {
  assert,
  assertDefined,
  assertEqual,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractGroupsPage,
  extractPersonsPage,
  ingestBatch,
  makeEvent,
  pollUntil,
  uniqueId,
  waitForEventUuids,
  waitForGroup,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const fa03GroupsTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA03-01',
    name: '$groupidentify creates B2B group with $group_set properties',
    description:
      'Ingests a $groupidentify event for company:acme_corp and verifies exact group type, key, and $group_set properties via GET /api/admin/projects/:pid/groups.',
    tier: 1,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'groupidentify'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa03-create');
      const actor = uniqueId('admin_usr');

      const ev = makeEvent({
        event: '$groupidentify',
        distinct_id: actor,
        properties: {
          $group_type: 'company',
          $group_key: 'acme_corp',
          $group_set: {
            name: 'Acme Corporation',
            plan: 'enterprise',
            seats: 120,
            arr_usd: 48_000,
          },
        },
      });
      const { ack } = await ingestBatch(ctx, proj, [ev], {
        context: 'T1-FA03-01 $groupidentify',
      });
      assertEqual(ack.accepted, 1, '$groupidentify accepted');

      const group = await waitForGroup(ctx, proj, 'company', 'acme_corp');
      assertEqual(group.group_type, 'company', 'group_type');
      assertEqual(group.group_key, 'acme_corp', 'group_key');
      assertEqual(group.properties['name'], 'Acme Corporation', 'group name');
      assertEqual(group.properties['plan'], 'enterprise', 'group plan');
      assertEqual(group.properties['seats'], 120, 'group seats');
      assertEqual(group.properties['arr_usd'], 48_000, 'group arr_usd');
    },
  },
  {
    id: 'T1-FA03-02',
    name: 'Events with $groups associate cleanly with existing B2B organization',
    description:
      'Identifies company:acme via $groupidentify, sends events carrying $groups: { company: "acme" }, and asserts both event association and single non-duplicated group record.',
    tier: 1,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'events'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa03-events');
      const user = uniqueId('org_member');

      const evGroup = makeEvent({
        event: '$groupidentify',
        distinct_id: user,
        properties: {
          $group_type: 'company',
          $group_key: 'acme',
          $group_set: { name: 'Acme Inc', tier: 'growth' },
        },
      });
      await ingestBatch(ctx, proj, [evGroup], { context: 'T1-FA03-02 groupidentify' });
      await waitForGroup(ctx, proj, 'company', 'acme');

      const ev1 = makeEvent({
        event: 'report_exported',
        distinct_id: user,
        properties: { $groups: { company: 'acme' }, format: 'csv' },
      });
      const ev2 = makeEvent({
        event: 'dashboard_shared',
        distinct_id: user,
        properties: { $groups: { company: 'acme' }, format: 'csv' },
      });
      await ingestBatch(ctx, proj, [ev1, ev2], { context: 'T1-FA03-02 grouped events' });

      const { byUuid } = await waitForEventUuids(ctx, proj, [ev1.uuid, ev2.uuid]);
      const row1 = byUuid.get(ev1.uuid);
      const row2 = byUuid.get(ev2.uuid);
      assertDefined(row1, 'ev1 persisted');
      assertDefined(row2, 'ev2 persisted');
      assertEqual(row1.groups?.['company'], 'acme', 'ev1 $groups.company');
      assertEqual(row2.groups?.['company'], 'acme', 'ev2 $groups.company');

      const groupsRes = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 50 });
      const groupsPage = extractGroupsPage(groupsRes, 'T1-FA03-02 listGroups');
      const acmeRecords = groupsPage.items.filter(
        (g) => g.group_type === 'company' && g.group_key === 'acme',
      );
      assertEqual(acmeRecords.length, 1, 'exactly 1 group record for company:acme');
      const acme = acmeRecords[0];
      assertDefined(acme, 'acme group record');
      assertEqual(acme.properties['name'], 'Acme Inc', 'group name intact');
      assertEqual(acme.properties['tier'], 'growth', 'group tier intact');
    },
  },
  {
    id: 'T1-FA03-03',
    name: 'All 5 B2B group types (group_type_index 0..4) coexist cleanly on events',
    description:
      'Registers all 5 supported B2B group types (company, workspace, team, project, region), attaches all 5 via $groups on one event, and verifies distinct indices 0..4 and full preservation.',
    tier: 1,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'multi-group-types'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa03-5types');
      const actor = uniqueId('multi_grp_usr');

      const specs = [
        { type: 'company', key: 'globex', label: 'Globex Corp' },
        { type: 'workspace', key: 'ws_eng', label: 'Engineering' },
        { type: 'team', key: 'team_platform', label: 'Platform' },
        { type: 'project', key: 'proj_mobile', label: 'Mobile App' },
        { type: 'region', key: 'eu_west', label: 'EU West' },
      ] as const;

      const groupEvents = specs.map((s) =>
        makeEvent({
          event: '$groupidentify',
          distinct_id: actor,
          properties: {
            $group_type: s.type,
            $group_key: s.key,
            $group_set: { label: s.label },
          },
        }),
      );
      const { ack } = await ingestBatch(ctx, proj, groupEvents, {
        context: 'T1-FA03-03 5 groupidentify batch',
      });
      assertEqual(ack.accepted, 5, 'all 5 $groupidentify events accepted');

      const evMulti = makeEvent({
        event: 'deployment_triggered',
        distinct_id: actor,
        properties: {
          $groups: {
            company: 'globex',
            workspace: 'ws_eng',
            team: 'team_platform',
            project: 'proj_mobile',
            region: 'eu_west',
          },
        },
      });
      await ingestBatch(ctx, proj, [evMulti], { context: 'T1-FA03-03 multi-group event' });

      const { byUuid } = await waitForEventUuids(ctx, proj, [evMulti.uuid]);
      const persistedMulti = byUuid.get(evMulti.uuid);
      assertDefined(persistedMulti, 'deployment_triggered persisted');

      const allGroups = await pollUntil(
        async () => {
          const res = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractGroupsPage(res, 'T1-FA03-03 listGroups').items;
        },
        (items) =>
          specs.every((s) => items.some((g) => g.group_type === s.type && g.group_key === s.key)),
        {
          signal: ctx.signal,
          description: 'all 5 B2B group types to persist',
          timeoutMs: 6_000,
        },
      );

      const observedIndices = new Set<number>();
      for (const s of specs) {
        const g = allGroups.find((item) => item.group_type === s.type && item.group_key === s.key);
        assertDefined(g, `group (${s.type}:${s.key}) must exist`);
        assertEqual(g.properties['label'], s.label, `label for ${s.type}:${s.key}`);
        if (g.group_type_index !== undefined) {
          assert(
            Number.isInteger(g.group_type_index) &&
              g.group_type_index >= 0 &&
              g.group_type_index <= 4,
            `group_type_index for ${s.type} must be in 0..4, got ${g.group_type_index}`,
          );
          observedIndices.add(g.group_type_index);
        }
        assertEqual(
          persistedMulti.groups?.[s.type],
          s.key,
          `event $groups.${s.type} preserved`,
        );
      }
      if (observedIndices.size > 0) {
        assertEqual(
          observedIndices.size,
          5,
          '5 distinct group types must occupy 5 distinct group_type_index slots in 0..4',
        );
      }
    },
  },
  {
    id: 'T1-FA03-04',
    name: 'Subsequent $groupidentify merges/updates properties without duplicating group records',
    description:
      'Sends two sequential $groupidentify calls for company:initech and verifies existing keys are preserved, updated keys change, and only 1 group record exists.',
    tier: 1,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'property-merge'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa03-merge');
      const actor = uniqueId('ops');

      const ev1 = makeEvent({
        event: '$groupidentify',
        distinct_id: actor,
        properties: {
          $group_type: 'company',
          $group_key: 'initech',
          $group_set: { name: 'Initech', plan: 'starter', seats: 10, industry: 'fintech' },
        },
      });
      await ingestBatch(ctx, proj, [ev1], { context: 'T1-FA03-04 groupidentify #1' });
      await waitForGroup(
        ctx,
        proj,
        'company',
        'initech',
        (g) => g.properties['plan'] === 'starter',
      );

      const ev2 = makeEvent({
        event: '$groupidentify',
        distinct_id: actor,
        properties: {
          $group_type: 'company',
          $group_key: 'initech',
          $group_set: { plan: 'enterprise', seats: 250, sso_enabled: true },
        },
      });
      await ingestBatch(ctx, proj, [ev2], { context: 'T1-FA03-04 groupidentify #2' });
      const updated = await waitForGroup(
        ctx,
        proj,
        'company',
        'initech',
        (g) => g.properties['plan'] === 'enterprise',
      );

      assertEqual(updated.properties['plan'], 'enterprise', 'plan updated');
      assertEqual(updated.properties['seats'], 250, 'seats updated');
      assertEqual(updated.properties['sso_enabled'], true, 'sso_enabled added');
      assertEqual(updated.properties['name'], 'Initech', 'existing name preserved');
      assertEqual(updated.properties['industry'], 'fintech', 'existing industry preserved');

      const listRes = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 });
      const page = extractGroupsPage(listRes, 'T1-FA03-04 listGroups');
      const matching = page.items.filter(
        (g) => g.group_type === 'company' && g.group_key === 'initech',
      );
      assertEqual(matching.length, 1, 'company:initech must not be duplicated on property update');
    },
  },
  {
    id: 'T1-FA03-05',
    name: 'Multi-user B2B attribution under shared organization with tenant isolation',
    description:
      'Attributes 3 distinct users to umbrella_org and 1 user to other_org, asserting exact group count, exact person count, and zero cross-tenant bleed.',
    tier: 1,
    featureArea: 'FA-03',
    projectFeatures: [7],
    requirements: { requiresServer: true },
    tags: ['groups', 'b2b', 'multi-user'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa03-multiuser');
      const alice = uniqueId('alice');
      const bob = uniqueId('bob');
      const carol = uniqueId('carol');
      const dave = uniqueId('dave');

      const seedEvents = [
        makeEvent({
          event: '$groupidentify',
          distinct_id: alice,
          properties: {
            $group_type: 'company',
            $group_key: 'umbrella_org',
            $group_set: { name: 'Umbrella Org', plan: 'scale' },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: dave,
          properties: {
            $group_type: 'company',
            $group_key: 'other_org',
            $group_set: { name: 'Other Org', plan: 'starter' },
          },
        }),
        makeEvent({
          event: 'workspace_action',
          distinct_id: alice,
          properties: { $groups: { company: 'umbrella_org' }, action: 'create' },
        }),
        makeEvent({
          event: 'workspace_action',
          distinct_id: bob,
          properties: { $groups: { company: 'umbrella_org' }, action: 'edit' },
        }),
        makeEvent({
          event: 'workspace_action',
          distinct_id: carol,
          properties: { $groups: { company: 'umbrella_org' }, action: 'export' },
        }),
        makeEvent({
          event: 'workspace_action',
          distinct_id: dave,
          properties: { $groups: { company: 'other_org' }, action: 'view' },
        }),
      ];

      await ingestBatch(ctx, proj, seedEvents, { context: 'T1-FA03-05 multi-user seed' });
      const { allEvents } = await waitForEventUuids(
        ctx,
        proj,
        seedEvents.map((e) => e.uuid),
      );
      await waitForGroup(ctx, proj, 'company', 'umbrella_org');
      await waitForGroup(ctx, proj, 'company', 'other_org');

      const groupsRes = await ctx.http.listGroups(proj.projectId, proj.adminAuth, { limit: 100 });
      const companyGroups = extractGroupsPage(groupsRes, 'T1-FA03-05 listGroups').items.filter(
        (g) => g.group_type === 'company',
      );
      assertEqual(companyGroups.length, 2, 'exactly 2 company groups');

      const personsRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 100 });
      const personsPage = extractPersonsPage(personsRes, 'T1-FA03-05 listPersons');
      assertEqual(personsPage.items.length, 4, 'exactly 4 distinct persons');

      const actions = allEvents.filter((e) => e.event === 'workspace_action');
      const umbrellaActors = new Set(
        actions.filter((e) => e.groups?.['company'] === 'umbrella_org').map((e) => e.distinct_id),
      );
      const otherActors = new Set(
        actions.filter((e) => e.groups?.['company'] === 'other_org').map((e) => e.distinct_id),
      );

      assertEqual(umbrellaActors.size, 3, 'umbrella_org has 3 distinct actors');
      assert(
        umbrellaActors.has(alice) && umbrellaActors.has(bob) && umbrellaActors.has(carol),
        'umbrella_org actors must be alice, bob, carol',
      );
      assertEqual(otherActors.size, 1, 'other_org has 1 distinct actor');
      assert(otherActors.has(dave), 'other_org actor must be dave');
      assert(!umbrellaActors.has(dave), 'dave must not bleed into umbrella_org');
    },
  },
];
