import type { E2ETestCase, FeatureAreaId } from '../types.js';
import { fa01IngestionTier2Tests } from './fa01-ingestion.js';
import { fa02IdentityTier2Tests } from './fa02-identity.js';
import { fa03GroupsTier2Tests } from './fa03-groups.js';
import { fa04AnalyticsTier2Tests } from './fa04-analytics.js';
import { fa05FlagsTier2Tests } from './fa05-flags.js';
import { fa06ExperimentsTier2Tests } from './fa06-experiments.js';
import { fa07WarehouseSyncTier2Tests } from './fa07-warehouse-sync.js';
import { fa08SdksTier2Tests } from './fa08-sdks.js';
import { fa09ReplayTier2Tests } from './fa09-replay.js';
import { fa10SqlConsoleTier2Tests } from './fa10-sql-console.js';
import { fa11McpTier2Tests } from './fa11-mcp.js';
import { fa12AuthDashboardTier2Tests } from './fa12-auth-dashboard.js';
import { fa13OpsDockerTier2Tests } from './fa13-ops-docker.js';

export const TIER2_TESTS_BY_AREA: Readonly<Record<FeatureAreaId, readonly E2ETestCase[]>> = {
  'FA-01': fa01IngestionTier2Tests,
  'FA-02': fa02IdentityTier2Tests,
  'FA-03': fa03GroupsTier2Tests,
  'FA-04': fa04AnalyticsTier2Tests,
  'FA-05': fa05FlagsTier2Tests,
  'FA-06': fa06ExperimentsTier2Tests,
  'FA-07': fa07WarehouseSyncTier2Tests,
  'FA-08': fa08SdksTier2Tests,
  'FA-09': fa09ReplayTier2Tests,
  'FA-10': fa10SqlConsoleTier2Tests,
  'FA-11': fa11McpTier2Tests,
  'FA-12': fa12AuthDashboardTier2Tests,
  'FA-13': fa13OpsDockerTier2Tests,
};

export const tier2Tests: readonly E2ETestCase[] = [
  ...fa01IngestionTier2Tests,
  ...fa02IdentityTier2Tests,
  ...fa03GroupsTier2Tests,
  ...fa04AnalyticsTier2Tests,
  ...fa05FlagsTier2Tests,
  ...fa06ExperimentsTier2Tests,
  ...fa07WarehouseSyncTier2Tests,
  ...fa08SdksTier2Tests,
  ...fa09ReplayTier2Tests,
  ...fa10SqlConsoleTier2Tests,
  ...fa11McpTier2Tests,
  ...fa12AuthDashboardTier2Tests,
  ...fa13OpsDockerTier2Tests,
];
