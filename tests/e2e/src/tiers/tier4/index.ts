import type { E2ETestCase } from '../types.js';
import { t401SaasLifecycleTest } from './t4-01-saas-lifecycle.js';
import { t402AbExperimentRevenueTest } from './t4-02-ab-experiment-revenue.js';
import { t403WarehouseRevenueJoinTest } from './t4-03-warehouse-revenue-join.js';
import { t404AiAgentMcpInvestigationTest } from './t4-04-ai-agent-mcp-investigation.js';
import { t405MobileWebReplayPrivacyTest } from './t4-05-mobile-web-replay-privacy.js';
import { t406WebRnSdkOfflineResilienceTest } from './t4-06-web-rn-sdk-offline-resilience.js';
import { t407Ops256mCostDrTest } from './t4-07-ops-256m-cost-dr.js';

export const TIER4_TESTS_BY_ID: Readonly<Record<string, E2ETestCase>> = {
  'T4-01': t401SaasLifecycleTest,
  'T4-02': t402AbExperimentRevenueTest,
  'T4-03': t403WarehouseRevenueJoinTest,
  'T4-04': t404AiAgentMcpInvestigationTest,
  'T4-05': t405MobileWebReplayPrivacyTest,
  'T4-06': t406WebRnSdkOfflineResilienceTest,
  'T4-07': t407Ops256mCostDrTest,
};

export const tier4Tests: readonly E2ETestCase[] = [
  t401SaasLifecycleTest,
  t402AbExperimentRevenueTest,
  t403WarehouseRevenueJoinTest,
  t404AiAgentMcpInvestigationTest,
  t405MobileWebReplayPrivacyTest,
  t406WebRnSdkOfflineResilienceTest,
  t407Ops256mCostDrTest,
];
