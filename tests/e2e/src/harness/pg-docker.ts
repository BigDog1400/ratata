import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import { promisify } from 'node:util';
import { registerSyncCleanup } from './signal-cleanup.js';

const execFileAsync = promisify(execFile);

export interface PgDockerOptions {
  readonly image?: string;
  readonly database?: string;
  readonly adminUser?: string;
  readonly adminPassword?: string;
  readonly readOnlyUser?: string;
  readonly readOnlyPassword?: string;
  readonly network?: string;
  readonly networkAlias?: string;
  readonly seedDefaultSchema?: boolean;
  readonly readyTimeoutMs?: number;
  readonly allowPull?: boolean;
}

export interface PgSqlResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface PgExecOptions {
  readonly asReadOnly?: boolean;
  readonly tuplesOnly?: boolean;
  readonly throwOnError?: boolean;
  readonly timeoutMs?: number;
}

export interface PgSeedSummary {
  readonly customersCount: number;
  readonly ordersCount: number;
  readonly subscriptionsCount: number;
  readonly activeMrrViewCount: number;
  readonly companyKeys: readonly string[];
  readonly distinctIds: readonly string[];
}

export interface PgDockerInstance {
  readonly containerId: string;
  readonly containerName: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly containerIp: string;
  readonly database: string;
  readonly adminUser: string;
  readonly adminPassword: string;
  readonly readOnlyUser: string;
  readonly readOnlyPassword: string;
  readonly dsn: string;
  readonly readOnlyDsn: string;
  readonly internalDsn: string;
  readonly internalReadOnlyDsn: string;
  readonly seedSummary: PgSeedSummary | null;

  execSql(sql: string, opts?: PgExecOptions): Promise<PgSqlResult>;
  execSqlAsReadOnly(sql: string, opts?: Omit<PgExecOptions, 'asReadOnly'>): Promise<PgSqlResult>;
  queryJson<T = Record<string, unknown>>(
    selectSql: string,
    opts?: { readonly asReadOnly?: boolean; readonly timeoutMs?: number },
  ): Promise<T[]>;
  refreshReadOnlyGrants(): Promise<void>;
  seedDefaultSchema(): Promise<PgSeedSummary>;
  insertIncrementalOrder(params: {
    readonly customerExternalId: string;
    readonly externalUserId: string;
    readonly amountCents: number;
    readonly status?: 'paid' | 'pending' | 'refunded';
    readonly updatedAtIso?: string;
  }): Promise<number>;
  attachToNetwork(
    networkName: string,
    alias?: string,
  ): Promise<{ readonly internalDsn: string; readonly internalReadOnlyDsn: string }>;
  logs(tail?: number): Promise<string>;
  stop(): Promise<void>;
}

export type PostgresTestContainer = PgDockerInstance;

export class PgDockerError extends Error {
  readonly details?: {
    readonly containerId?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
  };

  constructor(
    message: string,
    details?: {
      readonly containerId?: string;
      readonly stderr?: string;
      readonly exitCode?: number;
    },
  ) {
    super(message);
    this.name = 'PgDockerError';
    this.details = details;
  }
}

export class PgDockerSqlError extends PgDockerError {
  readonly sql: string;
  readonly stderr: string;
  readonly exitCode: number;

  constructor(message: string, sql: string, stderr: string, exitCode: number) {
    super(message, { stderr, exitCode });
    this.name = 'PgDockerSqlError';
    this.sql = sql;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

const activePgContainers = new Set<string>();
const activeEphemeralNetworks = new Set<string>();
let pgExitHookRegistered = false;

export function cleanupAllPgContainersSync(): void {
  if (activePgContainers.size > 0) {
    const ids = [...activePgContainers];
    activePgContainers.clear();
    try {
      execFileSync('docker', ['rm', '-f', '-v', ...ids], { stdio: 'ignore' });
    } catch {
      // Best-effort cleanup
    }
  }
  if (activeEphemeralNetworks.size > 0) {
    const nets = [...activeEphemeralNetworks];
    activeEphemeralNetworks.clear();
    for (const netName of nets) {
      try {
        execFileSync('docker', ['network', 'rm', netName], { stdio: 'ignore' });
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

function ensurePgExitHooks(): void {
  if (pgExitHookRegistered) {
    return;
  }
  pgExitHookRegistered = true;
  registerSyncCleanup(cleanupAllPgContainersSync);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDocker(args: readonly string[], timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', [...args], {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (err) {
    const e = err as { stderr?: string; code?: number; message?: string };
    throw new PgDockerError(
      `docker ${args.slice(0, 3).join(' ')} failed: ${e.stderr?.trim() || e.message || String(err)}`,
      {
        stderr: e.stderr,
        exitCode: typeof e.code === 'number' ? e.code : undefined,
      },
    );
  }
}

function probeTcpPort(host: string, port: number, timeoutMs = 1_500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => {
      socket.end();
      finish(true);
    });
    socket.once('error', () => finish(false));
  });
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export async function createEphemeralDockerNetwork(
  prefix = 'ratata-e2e-net',
): Promise<{ readonly name: string; remove(): Promise<void> }> {
  ensurePgExitHooks();
  const name = `${prefix}-${process.pid}-${randomBytes(4).toString('hex')}`;
  await runDocker(['network', 'create', '--label', 'ratata.e2e=true', name]);
  activeEphemeralNetworks.add(name);
  let removed = false;
  return {
    name,
    async remove() {
      if (removed) return;
      removed = true;
      activeEphemeralNetworks.delete(name);
      try {
        await runDocker(['network', 'rm', name]);
      } catch {
        // Ignore if already removed
      }
    },
  };
}

export async function startPgDocker(options: PgDockerOptions = {}): Promise<PgDockerInstance> {
  ensurePgExitHooks();

  const image = options.image ?? 'postgres:16-alpine';
  const database = options.database ?? `ratata_wh_${randomBytes(4).toString('hex')}`;
  const adminUser = options.adminUser ?? `pgadmin_${randomBytes(3).toString('hex')}`;
  const adminPassword = options.adminPassword ?? randomBytes(12).toString('hex');
  const readOnlyUser = options.readOnlyUser ?? `pgro_${randomBytes(3).toString('hex')}`;
  const readOnlyPassword = options.readOnlyPassword ?? randomBytes(12).toString('hex');
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
  const allowPull = options.allowPull ?? false;

  // 1. Preflight Docker daemon & image
  try {
    await runDocker(['info', '--format', '{{.ServerVersion}}'], 10_000);
  } catch (err) {
    throw new PgDockerError(
      `Docker daemon is unreachable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    await runDocker(['image', 'inspect', image], 10_000);
  } catch {
    if (allowPull) {
      await runDocker(['pull', image], 180_000);
    } else {
      throw new PgDockerError(
        `Docker image "${image}" not found locally. Pull it first or pass allowPull: true.`,
      );
    }
  }

  // 2. Launch container with ephemeral loopback port
  const containerName = `ratata-e2e-pg-${process.pid}-${randomBytes(4).toString('hex')}`;
  const runArgs: string[] = [
    'run',
    '-d',
    '--name',
    containerName,
    '--label',
    'ratata.e2e=true',
    '--label',
    'ratata.e2e.role=pg',
    '--label',
    `ratata.e2e.pid=${process.pid}`,
    '-p',
    '127.0.0.1:0:5432',
    '-e',
    `POSTGRES_DB=${database}`,
    '-e',
    `POSTGRES_USER=${adminUser}`,
    '-e',
    `POSTGRES_PASSWORD=${adminPassword}`,
    '-e',
    'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256',
  ];

  if (options.network !== undefined) {
    runArgs.push('--network', options.network);
    runArgs.push('--network-alias', options.networkAlias ?? 'pg');
  }

  runArgs.push(
    image,
    'postgres',
    '-c',
    'fsync=off',
    '-c',
    'synchronous_commit=off',
    '-c',
    'full_page_writes=off',
  );

  const runOut = await runDocker(runArgs, 30_000);
  const containerId = runOut.stdout.trim();
  if (containerId === '') {
    throw new PgDockerError('docker run returned empty container ID for PostgreSQL');
  }
  activePgContainers.add(containerId);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    activePgContainers.delete(containerId);
    try {
      await execFileAsync('docker', ['rm', '-f', '-v', containerId], { timeout: 20_000 });
    } catch {
      // Ignore if container already deleted
    }
  };

  const logs = async (tail = 100): Promise<string> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        'docker',
        ['logs', '--tail', String(tail), containerId],
        { timeout: 10_000 },
      );
      return `${stdout}${stderr}`;
    } catch {
      return '';
    }
  };

  const execSql = (sql: string, opts: PgExecOptions = {}): Promise<PgSqlResult> => {
    const asReadOnly = opts.asReadOnly ?? false;
    const tuplesOnly = opts.tuplesOnly ?? false;
    const throwOnError = opts.throwOnError ?? true;
    const timeoutMs = opts.timeoutMs ?? 15_000;

    const user = asReadOnly ? readOnlyUser : adminUser;
    const pw = asReadOnly ? readOnlyPassword : adminPassword;

    const psqlArgs = [
      'exec',
      '-i',
      '-e',
      `PGPASSWORD=${pw}`,
      containerId,
      'psql',
      '-h',
      '127.0.0.1',
      '-p',
      '5432',
      '-U',
      user,
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-X',
      '-q',
      ...(tuplesOnly ? ['-At', '-F', '\t'] : []),
    ];

    return new Promise<PgSqlResult>((resolve, reject) => {
      const child = spawn('docker', psqlArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(
          new PgDockerSqlError(
            `psql command timed out after ${timeoutMs} ms`,
            sql,
            Buffer.concat(stderrChunks).toString('utf8'),
            124,
          ),
        );
      }, timeoutMs);

      child.stdin.on('error', () => {
        // Prevent uncaught EPIPE exception when docker/psql closes stdin early
      });
      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new PgDockerError(`Failed spawning docker exec psql: ${err.message}`, { containerId }));
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const exitCode = code ?? 1;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (exitCode !== 0 && throwOnError) {
          reject(
            new PgDockerSqlError(
              `PostgreSQL SQL failed (exit ${exitCode}): ${stderr.trim()}`,
              sql,
              stderr,
              exitCode,
            ),
          );
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });

      child.stdin.end(sql, 'utf8');
    });
  };

  try {
    // 3. Discover host port & container IP
    const portOut = await runDocker(['port', containerId, '5432/tcp'], 10_000);
    const portMatch = /127\.0\.0\.1:(\d+)/.exec(portOut.stdout);
    if (portMatch === null || portMatch[1] === undefined) {
      throw new PgDockerError(
        `Failed to parse mapped Postgres port from "${portOut.stdout.trim()}"`,
        { containerId },
      );
    }
    const port = Number.parseInt(portMatch[1], 10);

    const ipOut = await runDocker(
      ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', containerId],
      10_000,
    );
    const containerIp =
      ipOut.stdout
        .trim()
        .split(/\s+/)
        .find((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s)) ?? '127.0.0.1';

    // 4. Two-phase readiness wait (eliminates initdb restart flake)
    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      const runningOut = await runDocker(
        ['inspect', '-f', '{{.State.Running}}', containerId],
        5_000,
      );
      if (runningOut.stdout.trim() !== 'true') {
        const containerLogs = await logs(100);
        throw new PgDockerError(
          `PostgreSQL container exited during startup.\nLogs:\n${containerLogs}`,
          { containerId, stderr: containerLogs },
        );
      }

      try {
        await execFileAsync(
          'docker',
          ['exec', containerId, 'pg_isready', '-h', '127.0.0.1', '-p', '5432', '-U', adminUser, '-d', database],
          { timeout: 5_000 },
        );
        const select1 = await execSql('SELECT 1;', {
          tuplesOnly: true,
          throwOnError: false,
          timeoutMs: 5_000,
        });
        if (select1.exitCode === 0 && select1.stdout.trim() === '1') {
          const tcpOk = await probeTcpPort('127.0.0.1', port, 1_500);
          if (tcpOk) {
            await sleep(200);
            const confirm = await execSql('SELECT 1;', {
              tuplesOnly: true,
              throwOnError: false,
              timeoutMs: 5_000,
            });
            if (confirm.exitCode === 0 && confirm.stdout.trim() === '1') {
              ready = true;
              break;
            }
          }
        }
      } catch {
        // Still starting
      }

      await sleep(250);
    }

    if (!ready) {
      const containerLogs = await logs(100);
      throw new PgDockerError(
        `Timed out after ${readyTimeoutMs} ms waiting for PostgreSQL container readiness.\nLogs:\n${containerLogs}`,
        { containerId, stderr: containerLogs },
      );
    }

    // 5. Provision dedicated read-only role
    const roSetupSql = `
      CREATE ROLE ${readOnlyUser} WITH LOGIN PASSWORD ${escapeSqlLiteral(readOnlyPassword)}
        NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      ALTER ROLE ${readOnlyUser} SET default_transaction_read_only = on;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${database} TO ${readOnlyUser};
      GRANT USAGE ON SCHEMA public TO ${readOnlyUser};
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${readOnlyUser};
      ALTER DEFAULT PRIVILEGES FOR ROLE ${adminUser} IN SCHEMA public
        GRANT SELECT ON TABLES TO ${readOnlyUser};
    `;
    await execSql(roSetupSql);

    const refreshReadOnlyGrants = async (): Promise<void> => {
      await execSql(`
        GRANT USAGE ON SCHEMA public TO ${readOnlyUser};
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${readOnlyUser};
      `);
    };

    const queryJson = async <T = Record<string, unknown>>(
      selectSql: string,
      opts?: { readonly asReadOnly?: boolean; readonly timeoutMs?: number },
    ): Promise<T[]> => {
      const cleaned = selectSql.trim().replace(/;+$/, '');
      const wrapped = `SELECT coalesce(json_agg(t), '[]'::json) FROM (${cleaned}) t;`;
      const res = await execSql(wrapped, {
        asReadOnly: opts?.asReadOnly ?? false,
        tuplesOnly: true,
        timeoutMs: opts?.timeoutMs,
      });
      const text = res.stdout.trim();
      return (text === '' ? [] : JSON.parse(text)) as T[];
    };

    const seedDefaultSchema = async (): Promise<PgSeedSummary> => {
      const ddlAndSeed = `
        CREATE TABLE IF NOT EXISTS customers (
          id SERIAL PRIMARY KEY,
          external_id TEXT NOT NULL UNIQUE,
          company_key TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL,
          name TEXT NOT NULL,
          plan TEXT NOT NULL,
          country TEXT NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE IF NOT EXISTS orders (
          id BIGSERIAL PRIMARY KEY,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          external_user_id TEXT NOT NULL,
          order_uuid UUID NOT NULL UNIQUE,
          amount_cents INTEGER NOT NULL,
          amount_usd NUMERIC(12, 2) NOT NULL,
          currency TEXT NOT NULL DEFAULT 'USD',
          status TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        );

        CREATE TABLE IF NOT EXISTS subscriptions (
          id SERIAL PRIMARY KEY,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          plan_tier TEXT NOT NULL,
          status TEXT NOT NULL,
          mrr_cents INTEGER NOT NULL,
          seats INTEGER NOT NULL,
          started_at TIMESTAMPTZ NOT NULL,
          canceled_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL
        );

        TRUNCATE TABLE orders, subscriptions, customers RESTART IDENTITY CASCADE;

        INSERT INTO customers (external_id, company_key, email, name, plan, country, is_active, metadata, created_at, updated_at) VALUES
          ('cust_acme', 'acme', 'ops@acme.test', 'Acme Corp', 'enterprise', 'US', TRUE, '{"tier":"gold","region":"na"}'::jsonb, '2026-10-01T00:00:00Z', '2026-12-01T10:00:00Z'),
          ('cust_globex', 'globex', 'billing@globex.test', 'Globex Inc', 'pro', 'DE', TRUE, '{"tier":"silver","region":"eu"}'::jsonb, '2026-10-05T00:00:00Z', '2026-12-02T10:00:00Z'),
          ('cust_initech', 'initech', 'admin@initech.test', 'Initech LLC', 'pro', 'US', TRUE, '{"tier":"silver","region":"na"}'::jsonb, '2026-10-10T00:00:00Z', '2026-12-03T10:00:00Z'),
          ('cust_umbrella', 'umbrella', 'contact@umbrella.test', 'Umbrella Bio', 'free', 'GB', FALSE, '{"tier":"free","region":"eu"}'::jsonb, '2026-10-15T00:00:00Z', '2026-12-04T10:00:00Z'),
          ('cust_stark', 'stark', 'finance@stark.test', 'Stark Labs', 'enterprise', 'US', TRUE, '{"tier":"platinum","region":"na"}'::jsonb, '2026-10-20T00:00:00Z', '2026-12-05T10:00:00Z');

        INSERT INTO orders (customer_id, external_user_id, order_uuid, amount_cents, amount_usd, currency, status, created_at, updated_at) VALUES
          (1, 'user_alice', '11111111-1111-4111-8111-111111111101', 49900, 499.00, 'USD', 'paid',     '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z'),
          (1, 'user_alice', '11111111-1111-4111-8111-111111111102', 15000, 150.00, 'USD', 'paid',     '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z'),
          (2, 'user_bob',   '11111111-1111-4111-8111-111111111103', 19900, 199.00, 'USD', 'paid',     '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z'),
          (2, 'user_bob',   '11111111-1111-4111-8111-111111111104',  5000,  50.00, 'USD', 'refunded', '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z'),
          (3, 'user_carol', '11111111-1111-4111-8111-111111111105',  9900,  99.00, 'USD', 'paid',     '2026-12-05T10:00:00Z', '2026-12-05T10:00:00Z'),
          (3, 'user_carol', '11111111-1111-4111-8111-111111111106', 12000, 120.00, 'USD', 'pending',  '2026-12-06T10:00:00Z', '2026-12-06T10:00:00Z'),
          (4, 'user_dave',  '11111111-1111-4111-8111-111111111107',  2500,  25.00, 'USD', 'paid',     '2026-12-07T10:00:00Z', '2026-12-07T10:00:00Z'),
          (5, 'user_eve',   '11111111-1111-4111-8111-111111111108', 99900, 999.00, 'USD', 'paid',     '2026-12-08T10:00:00Z', '2026-12-08T10:00:00Z'),
          (5, 'user_eve',   '11111111-1111-4111-8111-111111111109', 24900, 249.00, 'USD', 'paid',     '2026-12-09T10:00:00Z', '2026-12-09T10:00:00Z'),
          (1, 'user_alice', '11111111-1111-4111-8111-111111111110', 30000, 300.00, 'USD', 'paid',     '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z');

        INSERT INTO subscriptions (customer_id, plan_tier, status, mrr_cents, seats, started_at, canceled_at, updated_at) VALUES
          (1, 'enterprise', 'active',   49900, 50, '2026-10-01T00:00:00Z', NULL,                   '2026-12-01T12:00:00Z'),
          (2, 'pro',        'active',   19900, 15, '2026-10-05T00:00:00Z', NULL,                   '2026-12-02T12:00:00Z'),
          (3, 'pro',        'active',    9900,  8, '2026-10-10T00:00:00Z', NULL,                   '2026-12-03T12:00:00Z'),
          (5, 'enterprise', 'active',   99900, 90, '2026-10-20T00:00:00Z', NULL,                   '2026-12-05T12:00:00Z'),
          (4, 'pro',        'trialing',     0,  5, '2026-11-01T00:00:00Z', NULL,                   '2026-12-04T12:00:00Z'),
          (2, 'starter',    'canceled', 19900, 10, '2026-08-01T00:00:00Z', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z');

        CREATE OR REPLACE VIEW active_mrr_view AS
        SELECT
          c.id AS customer_id,
          c.external_id,
          c.company_key,
          c.name AS customer_name,
          s.plan_tier,
          s.mrr_cents,
          ROUND(s.mrr_cents / 100.0, 2) AS mrr_usd,
          s.seats,
          GREATEST(c.updated_at, s.updated_at) AS updated_at
        FROM customers c
        INNER JOIN subscriptions s ON s.customer_id = c.id
        WHERE c.is_active = TRUE AND s.status = 'active';
      `;
      await execSql(ddlAndSeed);
      await refreshReadOnlyGrants();

      return {
        customersCount: 5,
        ordersCount: 10,
        subscriptionsCount: 6,
        activeMrrViewCount: 4,
        companyKeys: ['acme', 'globex', 'initech', 'umbrella', 'stark'],
        distinctIds: ['user_alice', 'user_bob', 'user_carol', 'user_dave', 'user_eve'],
      };
    };

    const insertIncrementalOrder = async (params: {
      readonly customerExternalId: string;
      readonly externalUserId: string;
      readonly amountCents: number;
      readonly status?: 'paid' | 'pending' | 'refunded';
      readonly updatedAtIso?: string;
    }): Promise<number> => {
      const status = params.status ?? 'paid';
      const tsIso = params.updatedAtIso ?? new Date().toISOString();
      const amountUsd = (params.amountCents / 100).toFixed(2);
      const randHex = randomBytes(16).toString('hex');
      const orderUuid = `${randHex.slice(0, 8)}-${randHex.slice(8, 12)}-4${randHex.slice(13, 16)}-8${randHex.slice(17, 20)}-${randHex.slice(20, 32)}`;

      const sql = `
        INSERT INTO orders (customer_id, external_user_id, order_uuid, amount_cents, amount_usd, currency, status, created_at, updated_at)
        SELECT id, ${escapeSqlLiteral(params.externalUserId)}, ${escapeSqlLiteral(orderUuid)}::uuid,
               ${Math.trunc(params.amountCents)}, ${amountUsd}, 'USD', ${escapeSqlLiteral(status)},
               ${escapeSqlLiteral(tsIso)}::timestamptz, ${escapeSqlLiteral(tsIso)}::timestamptz
        FROM customers
        WHERE external_id = ${escapeSqlLiteral(params.customerExternalId)}
        RETURNING id;
      `;
      const res = await execSql(sql, { tuplesOnly: true });
      const id = Number.parseInt(res.stdout.trim(), 10);
      if (!Number.isSafeInteger(id)) {
        throw new PgDockerError(
          `insertIncrementalOrder failed: customer "${params.customerExternalId}" not found or no ID returned`,
          { containerId, stderr: res.stderr },
        );
      }
      return id;
    };

    const buildPgDsn = (user: string, pw: string, hostPart: string, portPart: number): string =>
      `postgres://${encodeURIComponent(user)}:${encodeURIComponent(pw)}@${hostPart}:${portPart}/${encodeURIComponent(database)}?sslmode=disable`;

    const attachToNetwork = async (
      networkName: string,
      alias = 'pg',
    ): Promise<{ readonly internalDsn: string; readonly internalReadOnlyDsn: string }> => {
      await runDocker(['network', 'connect', '--alias', alias, networkName, containerId], 15_000);
      return {
        internalDsn: buildPgDsn(adminUser, adminPassword, alias, 5432),
        internalReadOnlyDsn: buildPgDsn(readOnlyUser, readOnlyPassword, alias, 5432),
      };
    };

    let seedSummary: PgSeedSummary | null = null;
    if (options.seedDefaultSchema !== false) {
      seedSummary = await seedDefaultSchema();
    }

    const dsn = buildPgDsn(adminUser, adminPassword, '127.0.0.1', port);
    const readOnlyDsn = buildPgDsn(readOnlyUser, readOnlyPassword, '127.0.0.1', port);
    const internalHost = options.network !== undefined ? (options.networkAlias ?? 'pg') : containerIp;
    const internalDsn = buildPgDsn(adminUser, adminPassword, internalHost, 5432);
    const internalReadOnlyDsn = buildPgDsn(readOnlyUser, readOnlyPassword, internalHost, 5432);

    return {
      containerId,
      containerName,
      host: '127.0.0.1',
      port,
      containerIp,
      database,
      adminUser,
      adminPassword,
      readOnlyUser,
      readOnlyPassword,
      dsn,
      readOnlyDsn,
      internalDsn,
      internalReadOnlyDsn,
      seedSummary,
      execSql,
      execSqlAsReadOnly: (sql, opts) => execSql(sql, { ...opts, asReadOnly: true }),
      queryJson,
      refreshReadOnlyGrants,
      seedDefaultSchema,
      insertIncrementalOrder,
      attachToNetwork,
      logs,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
