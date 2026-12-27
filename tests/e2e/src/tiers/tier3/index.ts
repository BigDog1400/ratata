import type { E2ETestCase } from '../types.js';
import { tier3AnalyticsIdentityTests } from './analytics-identity.js';
import { tier3FlagsExperimentsWarehouseTests } from './flags-experiments-warehouse.js';
import { tier3ReplayMcpOpsTests } from './replay-mcp-ops.js';

export const TIER3_TESTS_BY_MODULE: Readonly<Record<string, readonly E2ETestCase[]>> = {
  'analytics-identity': tier3AnalyticsIdentityTests,
  'flags-experiments-warehouse': tier3FlagsExperimentsWarehouseTests,
  'replay-mcp-ops': tier3ReplayMcpOpsTests,
};

export const tier3Tests: readonly E2ETestCase[] = [
  ...tier3AnalyticsIdentityTests,
  ...tier3FlagsExperimentsWarehouseTests,
  ...tier3ReplayMcpOpsTests,
];
