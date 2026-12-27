import type { E2ETestCase, FeatureAreaId } from '../types.js';
import { fa01IngestionTests } from './fa01-ingestion.js';
import { fa02IdentityTests } from './fa02-identity.js';
import { fa03GroupsTests } from './fa03-groups.js';
import { fa04AnalyticsTests } from './fa04-analytics.js';
import { fa05FlagsTests } from './fa05-flags.js';
import { fa06ExperimentsTests } from './fa06-experiments.js';
import { fa07WarehouseSyncTests } from './fa07-warehouse-sync.js';
import { fa08SdksTests } from './fa08-sdks.js';
import { fa09ReplayTests } from './fa09-replay.js';
import { fa10SqlConsoleTests } from './fa10-sql-console.js';
import { fa11McpTests } from './fa11-mcp.js';
import { fa12AuthDashboardTests } from './fa12-auth-dashboard.js';
import { fa13OpsDockerTests } from './fa13-ops-docker.js';

export const TIER1_TESTS_BY_AREA: Readonly<Record<FeatureAreaId, readonly E2ETestCase[]>> = {
  'FA-01': fa01IngestionTests,
  'FA-02': fa02IdentityTests,
  'FA-03': fa03GroupsTests,
  'FA-04': fa04AnalyticsTests,
  'FA-05': fa05FlagsTests,
  'FA-06': fa06ExperimentsTests,
  'FA-07': fa07WarehouseSyncTests,
  'FA-08': fa08SdksTests,
  'FA-09': fa09ReplayTests,
  'FA-10': fa10SqlConsoleTests,
  'FA-11': fa11McpTests,
  'FA-12': fa12AuthDashboardTests,
  'FA-13': fa13OpsDockerTests,
};

export const tier1Tests: readonly E2ETestCase[] = [
  ...fa01IngestionTests,
  ...fa02IdentityTests,
  ...fa03GroupsTests,
  ...fa04AnalyticsTests,
  ...fa05FlagsTests,
  ...fa06ExperimentsTests,
  ...fa07WarehouseSyncTests,
  ...fa08SdksTests,
  ...fa09ReplayTests,
  ...fa10SqlConsoleTests,
  ...fa11McpTests,
  ...fa12AuthDashboardTests,
  ...fa13OpsDockerTests,
];
