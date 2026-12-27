import {
  FEATURE_AREA_IDS,
  type E2ETestCase,
  type FeatureAreaId,
  type TestRequirements,
  type TierNumber,
} from './tiers/types.js';
import { CliConfigError } from './harness/runner.js';
import { tier1Tests } from './tiers/tier1/index.js';
import { tier2Tests } from './tiers/tier2/index.js';
import { tier3Tests } from './tiers/tier3/index.js';
import { tier4Tests } from './tiers/tier4/index.js';

const VALID_TIERS = new Set<TierNumber>([1, 2, 3, 4]);
const VALID_AREAS = new Set<FeatureAreaId>(FEATURE_AREA_IDS);
const VALID_REQUIREMENT_KEYS = new Set<keyof TestRequirements>([
  'requiresServer',
  'requiresDocker',
  'requiresPostgres',
  'requiresS3Mock',
  'requiresSdkBuild',
  'requiresDashboardDist',
  'isolatedServer',
]);

export function validateRegistry(tests: readonly E2ETestCase[]): void {
  const seenIds = new Set<string>();

  for (const test of tests) {
    if (typeof test.id !== 'string' || test.id.trim() === '') {
      throw new CliConfigError('INVALID_TEST_METADATA', 'Registered test has empty id');
    }
    if (seenIds.has(test.id)) {
      throw new CliConfigError('DUPLICATE_TEST_ID', `Duplicate E2E test ID registered: "${test.id}"`);
    }
    seenIds.add(test.id);

    if (!VALID_TIERS.has(test.tier)) {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" has invalid tier: ${String(test.tier)}`,
      );
    }
    if (!VALID_AREAS.has(test.featureArea)) {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" has invalid featureArea: "${String(test.featureArea)}"`,
      );
    }
    if (test.featureAreas !== undefined) {
      const seenAreas = new Set<FeatureAreaId>();
      for (const area of test.featureAreas) {
        if (!VALID_AREAS.has(area)) {
          throw new CliConfigError(
            'INVALID_TEST_METADATA',
            `Test "${test.id}" has invalid entry in featureAreas: "${String(area)}"`,
          );
        }
        if (seenAreas.has(area)) {
          throw new CliConfigError(
            'INVALID_TEST_METADATA',
            `Test "${test.id}" has duplicate entry in featureAreas: "${area}"`,
          );
        }
        seenAreas.add(area);
      }
    }
    if (
      !Array.isArray(test.projectFeatures) ||
      test.projectFeatures.length === 0 ||
      test.projectFeatures.some((n) => !Number.isInteger(n) || n < 1 || n > 26)
    ) {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" must specify non-empty projectFeatures in range 1..26`,
      );
    }
    if (
      test.requirements === null ||
      typeof test.requirements !== 'object' ||
      Array.isArray(test.requirements)
    ) {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" must declare a plain TestRequirements object`,
      );
    }
    for (const [reqKey, reqVal] of Object.entries(test.requirements)) {
      if (!VALID_REQUIREMENT_KEYS.has(reqKey as keyof TestRequirements)) {
        throw new CliConfigError(
          'INVALID_TEST_METADATA',
          `Test "${test.id}" has unknown requirement key "${reqKey}"`,
        );
      }
      if (reqVal !== undefined && typeof reqVal !== 'boolean') {
        throw new CliConfigError(
          'INVALID_TEST_METADATA',
          `Test "${test.id}" requirement "${reqKey}" must be boolean, got ${typeof reqVal}`,
        );
      }
    }
    if (typeof test.name !== 'string' || test.name.trim() === '') {
      throw new CliConfigError('INVALID_TEST_METADATA', `Test "${test.id}" has empty name`);
    }
    if (typeof test.description !== 'string' || test.description.trim() === '') {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" has empty description`,
      );
    }
    if (typeof test.run !== 'function') {
      throw new CliConfigError(
        'INVALID_TEST_METADATA',
        `Test "${test.id}" has non-function run handler`,
      );
    }
  }
}

/**
 * Central E2E test registry.
 * Sub-Milestones E2E-2, E2E-3, and E2E-4 register Tier 1, Tier 2, Tier 3, and Tier 4 tests here.
 */
export function getAllTests(): readonly E2ETestCase[] {
  const registered: E2ETestCase[] = [
    ...tier1Tests,
    ...tier2Tests,
    ...tier3Tests,
    ...tier4Tests,
  ];
  validateRegistry(registered);
  return registered;
}
