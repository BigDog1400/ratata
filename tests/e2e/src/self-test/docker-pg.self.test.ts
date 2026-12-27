import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  HARD_256MB_BYTES,
  startDocker256mContainer,
} from '../harness/docker-256m.js';
import { PgDockerSqlError, startPgDocker } from '../harness/pg-docker.js';

const execFileAsync = promisify(execFile);

async function containerExists(id: string): Promise<boolean> {
  try {
    await execFileAsync('docker', ['inspect', id], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

describe('Real Docker 256MB & PostgreSQL 16 Helpers Smoke Verification', () => {
  it('enforces exact 256 MiB cgroup v2 ceiling (268,435,456 B / 0 swap) on alpine:latest and removes container on stop', async () => {
    const container = await startDocker256mContainer({
      image: 'alpine:latest',
      cmd: ['sh', '-c', 'sleep 30'],
      memoryLimitMb: 256,
      mountDataVolume: true,
    });

    const cid = container.containerId;
    try {
      const metrics = await container.verifyHard256mCeiling();
      expect(metrics.memoryMaxBytes).toBe(HARD_256MB_BYTES);
      expect(metrics.memorySwapMaxBytes).toBe(0);
      expect(metrics.source).toBe('host-cgroup-v2');
      expect(metrics.memoryCurrentBytes).toBeGreaterThan(0);
      expect(metrics.memoryPeakBytes).not.toBeNull();
      expect(metrics.memoryPeakBytes ?? 0).toBeGreaterThanOrEqual(metrics.memoryCurrentBytes);
      expect(metrics.oomKillEvents).toBe(0);
    } finally {
      const report = await container.stop();
      expect(report.oomKilled).toBe(false);
    }

    expect(await containerExists(cid)).toBe(false);
  });

  it('starts real postgres:16-alpine, verifies seeded active_mrr_view & read-only enforcement, inserts incremental order, and removes container+volume', async () => {
    const pg = await startPgDocker({ seedDefaultSchema: true });
    const cid = pg.containerId;

    try {
      expect(pg.seedSummary?.customersCount).toBe(5);
      expect(pg.seedSummary?.ordersCount).toBe(10);
      expect(pg.seedSummary?.activeMrrViewCount).toBe(4);

      const viewStats = await pg.queryJson<{ readonly n: number; readonly total_mrr: number }>(
        'SELECT count(*)::int AS n, sum(mrr_cents)::int AS total_mrr FROM active_mrr_view',
        { asReadOnly: true },
      );
      expect(viewStats).toEqual([{ n: 4, total_mrr: 179_600 }]);

      const custCount = await pg.execSqlAsReadOnly('SELECT count(*) FROM customers;', {
        tuplesOnly: true,
      });
      expect(custCount.stdout.trim()).toBe('5');

      // Read-only role MUST reject mutations
      await expect(pg.execSqlAsReadOnly('DELETE FROM customers;')).rejects.toThrow(
        PgDockerSqlError,
      );

      // Incremental order insertion
      const newOrderId = await pg.insertIncrementalOrder({
        customerExternalId: 'cust_acme',
        externalUserId: 'user_alice',
        amountCents: 12_500,
        status: 'paid',
      });
      expect(newOrderId).toBeGreaterThan(10);

      const orderCount = await pg.execSql('SELECT count(*) FROM orders;', { tuplesOnly: true });
      expect(orderCount.stdout.trim()).toBe('11');
    } finally {
      await pg.stop();
    }

    expect(await containerExists(cid)).toBe(false);
  });
});
