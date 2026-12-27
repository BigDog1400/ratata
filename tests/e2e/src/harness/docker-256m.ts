import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { getRepoRoot } from './server.js';
import { registerSyncCleanup } from './signal-cleanup.js';

const execFileAsync = promisify(execFile);

export const HARD_256MB_BYTES = 256 * 1024 * 1024; // 268_435_456

export interface BuildDockerImageOptions {
  readonly tag?: string;
  readonly repoRoot?: string;
  readonly dockerfile?: string;
  readonly noCache?: boolean;
  readonly timeoutMs?: number;
}

export interface ContainerMemoryMetrics {
  readonly source: 'host-cgroup-v2' | 'container-cgroup-v2' | 'docker-stats';
  readonly memoryMaxBytes: number;
  readonly memorySwapMaxBytes: number | null;
  readonly memorySwapUncapped?: boolean;
  readonly memoryCurrentBytes: number;
  readonly memoryPeakBytes: number | null;
  readonly anonRssBytes: number | null;
  readonly fileCacheBytes: number | null;
  readonly oomEvents: number;
  readonly oomKillEvents: number;
  readonly sampledAtIso: string;
}

export interface ContainerInspectState {
  readonly fullId: string;
  readonly running: boolean;
  readonly status: string;
  readonly exitCode: number;
  readonly oomKilled: boolean;
  readonly pid: number;
  readonly hostConfigMemory: number;
  readonly hostConfigMemorySwap: number;
  readonly restartCount: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface Docker256mStopReport {
  readonly containerId: string;
  readonly oomKilled: boolean;
  readonly exitCode: number;
  readonly finalMetrics: ContainerMemoryMetrics | null;
  readonly peakBytesObserved: number | null;
  readonly logsTail: string;
}

export interface Docker256mContainerOptions {
  readonly image: string;
  readonly cmd?: readonly string[];
  readonly memoryLimitMb?: number;
  readonly cpus?: string;
  readonly containerPort?: number;
  readonly dataDir?: string;
  readonly mountDataVolume?: boolean;
  readonly preserveDataDir?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly network?: string;
  readonly addHostGateway?: boolean;
  readonly healthCheck?:
    | 'none'
    | {
        readonly path: string;
        readonly expectedStatus?: number;
        readonly timeoutMs?: number;
      };
}

export interface RatataDocker256mOptions {
  readonly image?: string;
  readonly buildIfMissing?: boolean;
  readonly repoRoot?: string;
  readonly containerPort?: number;
  readonly dataDir?: string;
  readonly preserveDataDir?: boolean;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly encryptionKey?: string;
  readonly s3?: {
    readonly endpoint: string;
    readonly bucket: string;
    readonly accessKey: string;
    readonly secretKey: string;
  };
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly network?: string;
  readonly readyTimeoutMs?: number;
}

export interface Docker256mContainer {
  readonly containerId: string;
  readonly fullContainerId: string;
  readonly containerName: string;
  readonly image: string;
  readonly hostPort: number | null;
  readonly baseUrl: string | null;
  readonly dataDir: string | null;

  readMemoryMetrics(): Promise<ContainerMemoryMetrics>;
  inspectState(): Promise<ContainerInspectState>;
  verifyHard256mCeiling(): Promise<ContainerMemoryMetrics>;
  logs(tail?: number): Promise<string>;
  stop(): Promise<Docker256mStopReport>;
}

export interface RatataDocker256mInstance extends Docker256mContainer {
  readonly baseUrl: string;
  readonly hostPort: number;
  readonly dataDir: string;
  readonly adminEmail: string;
  readonly adminPassword: string;
  readonly encryptionKey: string;
}

export class Docker256mError extends Error {
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'Docker256mError';
    this.details = details;
  }
}

const activeDocker256mContainers = new Set<string>();
const activeTempDirs = new Set<string>();
let docker256mExitHookRegistered = false;

export function cleanupAllDocker256mContainersSync(): void {
  if (activeDocker256mContainers.size > 0) {
    const ids = [...activeDocker256mContainers];
    activeDocker256mContainers.clear();
    try {
      execFileSync('docker', ['rm', '-f', '-v', ...ids], { stdio: 'ignore' });
    } catch {
      // Best-effort cleanup
    }
  }
  if (activeTempDirs.size > 0) {
    const dirs = [...activeTempDirs];
    activeTempDirs.clear();
    for (const dir of dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

function ensureDocker256mExitHooks(): void {
  if (docker256mExitHookRegistered) {
    return;
  }
  docker256mExitHookRegistered = true;
  registerSyncCleanup(cleanupAllDocker256mContainersSync);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runDockerCmd(
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', [...args], {
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (err) {
    const e = err as { stderr?: string; message?: string; code?: number };
    throw new Docker256mError(
      `docker ${args.slice(0, 3).join(' ')} failed: ${e.stderr?.trim() || e.message || String(err)}`,
      { stderr: e.stderr, code: e.code },
    );
  }
}

export async function getDockerBridgeGateway(): Promise<string> {
  try {
    const { stdout } = await runDockerCmd(
      ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}'],
      10_000,
    );
    const ip = stdout.trim();
    return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : '172.17.0.1';
  } catch {
    return '172.17.0.1';
  }
}

export async function dockerImageExists(tag: string): Promise<boolean> {
  try {
    await execFileAsync('docker', ['image', 'inspect', tag], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function buildRatataDockerImage(
  opts: BuildDockerImageOptions = {},
): Promise<{ readonly tag: string; readonly imageId: string; readonly sizeBytes: number }> {
  const tag = opts.tag ?? 'ratata:e2e';
  const repoRoot = opts.repoRoot ?? getRepoRoot();
  const dockerfile = opts.dockerfile
    ? path.resolve(repoRoot, opts.dockerfile)
    : path.join(repoRoot, 'Dockerfile');

  if (!fs.existsSync(dockerfile)) {
    throw new Docker256mError(
      `Cannot build Docker image "${tag}": Dockerfile not found at ${dockerfile}`,
    );
  }

  const buildArgs = ['build', '-t', tag, '-f', dockerfile];
  if (opts.noCache) {
    buildArgs.push('--no-cache');
  }
  buildArgs.push(repoRoot);

  await runDockerCmd(buildArgs, opts.timeoutMs ?? 600_000);
  const { stdout } = await runDockerCmd(
    ['image', 'inspect', '--format', '{{.Id}} {{.Size}}', tag],
    10_000,
  );
  const [imageId = '', sizeStr = '0'] = stdout.trim().split(/\s+/);
  return {
    tag,
    imageId,
    sizeBytes: Number.parseInt(sizeStr, 10) || 0,
  };
}

function parseCgroupLimit(raw: string | null): number | 'max' | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed === 'max') return 'max';
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseIntOrNull(raw: string | null): number | null {
  const res = parseCgroupLimit(raw);
  return typeof res === 'number' ? res : null;
}

function readFileOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseKeyValFile(content: string | null): Map<string, number> {
  const map = new Map<string, number>();
  if (content === null) return map;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[0] !== undefined && parts[1] !== undefined) {
      const val = Number.parseInt(parts[1], 10);
      if (Number.isFinite(val)) {
        map.set(parts[0], val);
      }
    }
  }
  return map;
}

function parseHumanBytes(token: string): number {
  const match = /^([\d.]+)\s*(B|KiB|MiB|GiB|TiB|kB|MB|GB|TB)$/i.exec(token.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) {
    return 0;
  }
  const num = Number.parseFloat(match[1]);
  const unit = match[2];
  const multipliers: Record<string, number> = {
    B: 1,
    KiB: 1024,
    MiB: 1024 ** 2,
    GiB: 1024 ** 3,
    TiB: 1024 ** 4,
    kB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
  };
  const foundKey = Object.keys(multipliers).find(
    (k) => k.toLowerCase() === unit.toLowerCase(),
  );
  return Math.round(num * (foundKey !== undefined ? (multipliers[foundKey] ?? 1) : 1));
}

function resolveHostCgroupDir(fullId: string, pid: number): string | null {
  const candidates: string[] = [
    `/sys/fs/cgroup/system.slice/docker-${fullId}.scope`,
    `/sys/fs/cgroup/docker/${fullId}`,
  ];

  if (pid > 0) {
    const procCgroup = readFileOrNull(`/proc/${pid}/cgroup`);
    if (procCgroup !== null) {
      for (const line of procCgroup.split(/\r?\n/)) {
        if (line.startsWith('0::')) {
          const rel = line.slice(3).trim();
          if (rel.startsWith('/')) {
            candidates.push(`/sys/fs/cgroup${rel}`);
          }
        }
      }
    }
  }

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'memory.max')) && fs.existsSync(path.join(dir, 'memory.current'))) {
      return dir;
    }
  }
  return null;
}

interface RawDockerInspect {
  readonly Id?: string;
  readonly State?: {
    readonly Running?: boolean;
    readonly Status?: string;
    readonly ExitCode?: number;
    readonly OOMKilled?: boolean;
    readonly Pid?: number;
    readonly StartedAt?: string;
    readonly FinishedAt?: string;
  };
  readonly RestartCount?: number;
  readonly HostConfig?: {
    readonly Memory?: number;
    readonly MemorySwap?: number;
  };
}

async function removeTempDirWithFallback(dir: string): Promise<void> {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Container may have created root-owned files inside /data
  }
  try {
    await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${dir}:/cleanup`,
        'alpine:latest',
        'sh',
        '-c',
        'rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*',
      ],
      { timeout: 15_000 },
    );
  } catch {
    // Ignore fallback failure
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

export async function startDocker256mContainer(
  opts: Docker256mContainerOptions,
): Promise<Docker256mContainer> {
  ensureDocker256mExitHooks();

  const memoryLimitMb = opts.memoryLimitMb ?? 256;
  const cpus = opts.cpus ?? '1';
  const mountDataVolume = opts.mountDataVolume ?? true;
  const preserveDataDir = opts.preserveDataDir ?? false;
  const addHostGateway = opts.addHostGateway ?? true;

  let dataDir: string | null = null;
  let ownsDataDir = false;

  if (mountDataVolume) {
    if (opts.dataDir !== undefined) {
      dataDir = opts.dataDir;
      fs.mkdirSync(dataDir, { recursive: true });
    } else {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratata-e2e-data-'));
      fs.chmodSync(dataDir, 0o777);
      ownsDataDir = true;
      if (!preserveDataDir) {
        activeTempDirs.add(dataDir);
      }
    }
  }

  const containerName = `ratata-e2e-256m-${process.pid}-${randomBytes(4).toString('hex')}`;
  const runArgs: string[] = [
    'run',
    '-d',
    '--name',
    containerName,
    `--memory=${memoryLimitMb}m`,
    `--memory-swap=${memoryLimitMb}m`,
    `--cpus=${cpus}`,
    '--label',
    'ratata.e2e=true',
    '--label',
    'ratata.e2e.role=server-256m',
    '--label',
    `ratata.e2e.pid=${process.pid}`,
  ];

  if (addHostGateway) {
    runArgs.push('--add-host=host.docker.internal:host-gateway');
  }
  if (opts.containerPort !== undefined) {
    runArgs.push('-p', `127.0.0.1:0:${opts.containerPort}`);
  }
  if (opts.network !== undefined) {
    runArgs.push('--network', opts.network);
  }
  if (dataDir !== null) {
    runArgs.push('-v', `${dataDir}:/data`);
  }
  if (opts.env !== undefined) {
    for (const [k, v] of Object.entries(opts.env)) {
      runArgs.push('-e', `${k}=${v}`);
    }
  }
  runArgs.push(opts.image);
  if (opts.cmd !== undefined && opts.cmd.length > 0) {
    runArgs.push(...opts.cmd);
  }

  let containerId = '';
  try {
    const runOut = await runDockerCmd(runArgs, 30_000);
    containerId = runOut.stdout.trim();
    if (containerId === '') {
      throw new Docker256mError(`docker run returned empty container ID for image ${opts.image}`);
    }
    activeDocker256mContainers.add(containerId);
  } catch (err) {
    if (ownsDataDir && dataDir !== null && !preserveDataDir) {
      activeTempDirs.delete(dataDir);
      await removeTempDirWithFallback(dataDir);
    }
    throw err;
  }

  let maxObservedPeak: number | null = null;
  let stopped = false;

  const inspectState = async (): Promise<ContainerInspectState> => {
    const { stdout } = await runDockerCmd(['inspect', containerId], 10_000);
    const parsedArr = JSON.parse(stdout) as RawDockerInspect[];
    const entry = parsedArr[0];
    if (entry === undefined) {
      throw new Docker256mError(`docker inspect returned empty array for ${containerId}`);
    }
    return {
      fullId: entry.Id ?? containerId,
      running: entry.State?.Running ?? false,
      status: entry.State?.Status ?? 'unknown',
      exitCode: entry.State?.ExitCode ?? -1,
      oomKilled: entry.State?.OOMKilled ?? false,
      pid: entry.State?.Pid ?? 0,
      hostConfigMemory: entry.HostConfig?.Memory ?? 0,
      hostConfigMemorySwap: entry.HostConfig?.MemorySwap ?? 0,
      restartCount: entry.RestartCount ?? 0,
      startedAt: entry.State?.StartedAt ?? '',
      finishedAt: entry.State?.FinishedAt ?? '',
    };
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

  const readMemoryMetrics = async (): Promise<ContainerMemoryMetrics> => {
    const state = await inspectState();
    const nowIso = new Date().toISOString();

    // Tier A: Host cgroup v2 sysfs (works on distroless/scratch with zero shell!)
    const hostCgroupDir = resolveHostCgroupDir(state.fullId, state.pid);
    if (hostCgroupDir !== null) {
      const memMaxRaw = parseCgroupLimit(readFileOrNull(path.join(hostCgroupDir, 'memory.max')));
      const memSwapMaxRaw = parseCgroupLimit(
        readFileOrNull(path.join(hostCgroupDir, 'memory.swap.max')),
      );
      const memCurr = parseIntOrNull(readFileOrNull(path.join(hostCgroupDir, 'memory.current'))) ?? 0;
      const memPeak = parseIntOrNull(readFileOrNull(path.join(hostCgroupDir, 'memory.peak')));
      const eventsMap = parseKeyValFile(readFileOrNull(path.join(hostCgroupDir, 'memory.events')));
      const statMap = parseKeyValFile(readFileOrNull(path.join(hostCgroupDir, 'memory.stat')));

      const peakCandidate = memPeak ?? memCurr;
      maxObservedPeak =
        maxObservedPeak === null ? peakCandidate : Math.max(maxObservedPeak, peakCandidate);

      return {
        source: 'host-cgroup-v2',
        memoryMaxBytes:
          memMaxRaw === 'max'
            ? Number.POSITIVE_INFINITY
            : memMaxRaw ?? state.hostConfigMemory,
        memorySwapMaxBytes: typeof memSwapMaxRaw === 'number' ? memSwapMaxRaw : null,
        memorySwapUncapped: memSwapMaxRaw === 'max',
        memoryCurrentBytes: memCurr,
        memoryPeakBytes: maxObservedPeak,
        anonRssBytes: statMap.get('anon') ?? null,
        fileCacheBytes: statMap.get('file') ?? null,
        oomEvents: eventsMap.get('oom') ?? 0,
        oomKillEvents: eventsMap.get('oom_kill') ?? 0,
        sampledAtIso: nowIso,
      };
    }

    // Tier B: Container-side cgroup v2 via docker exec (if container has /bin/sh)
    try {
      const probeScript =
        'echo "MAX=$(cat /sys/fs/cgroup/memory.max 2>/dev/null)"; ' +
        'echo "SWAP=$(cat /sys/fs/cgroup/memory.swap.max 2>/dev/null)"; ' +
        'echo "CURR=$(cat /sys/fs/cgroup/memory.current 2>/dev/null)"; ' +
        'echo "PEAK=$(cat /sys/fs/cgroup/memory.peak 2>/dev/null)"; ' +
        'cat /sys/fs/cgroup/memory.events 2>/dev/null';
      const { stdout } = await execFileAsync(
        'docker',
        ['exec', containerId, 'sh', '-c', probeScript],
        { timeout: 5_000 },
      );
      const kv = new Map<string, string>();
      const events = new Map<string, number>();
      for (const line of stdout.split(/\r?\n/)) {
        if (line.includes('=')) {
          const [k, v = ''] = line.split('=');
          if (k !== undefined) kv.set(k.trim(), v.trim());
        } else {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[0] !== undefined && parts[1] !== undefined) {
            const parsed = Number.parseInt(parts[1], 10);
            if (Number.isFinite(parsed)) events.set(parts[0], parsed);
          }
        }
      }
      const memMaxRaw = parseCgroupLimit(kv.get('MAX') ?? null);
      const memSwapMaxRaw = parseCgroupLimit(kv.get('SWAP') ?? null);
      const memCurr = parseIntOrNull(kv.get('CURR') ?? null);
      const memPeak = parseIntOrNull(kv.get('PEAK') ?? null);
      if (memMaxRaw !== null && memCurr !== null) {
        const peakCandidate = memPeak ?? memCurr;
        maxObservedPeak =
          maxObservedPeak === null ? peakCandidate : Math.max(maxObservedPeak, peakCandidate);
        return {
          source: 'container-cgroup-v2',
          memoryMaxBytes: memMaxRaw === 'max' ? Number.POSITIVE_INFINITY : memMaxRaw,
          memorySwapMaxBytes: typeof memSwapMaxRaw === 'number' ? memSwapMaxRaw : null,
          memorySwapUncapped: memSwapMaxRaw === 'max',
          memoryCurrentBytes: memCurr,
          memoryPeakBytes: maxObservedPeak,
          anonRssBytes: null,
          fileCacheBytes: null,
          oomEvents: events.get('oom') ?? 0,
          oomKillEvents: events.get('oom_kill') ?? 0,
          sampledAtIso: nowIso,
        };
      }
    } catch {
      // Distroless/scratch container without sh -> fall through to Tier C
    }

    // Tier C: docker stats --no-stream fallback
    const { stdout } = await runDockerCmd(
      ['stats', '--no-stream', '--format', '{{json .}}', containerId],
      10_000,
    );
    const statObj = JSON.parse(stdout.trim()) as { MemUsage?: string };
    const memUsage = statObj.MemUsage ?? '0B / 0B';
    const [usedStr = '0B', limitStr = '0B'] = memUsage.split('/');
    const currentBytes = parseHumanBytes(usedStr);
    const limitBytes = state.hostConfigMemory > 0 ? state.hostConfigMemory : parseHumanBytes(limitStr);
    maxObservedPeak =
      maxObservedPeak === null ? currentBytes : Math.max(maxObservedPeak, currentBytes);

    return {
      source: 'docker-stats',
      memoryMaxBytes: limitBytes,
      memorySwapMaxBytes:
        state.hostConfigMemory > 0 && state.hostConfigMemorySwap === state.hostConfigMemory
          ? 0
          : null,
      memoryCurrentBytes: currentBytes,
      memoryPeakBytes: maxObservedPeak,
      anonRssBytes: null,
      fileCacheBytes: null,
      oomEvents: state.oomKilled ? 1 : 0,
      oomKillEvents: state.oomKilled ? 1 : 0,
      sampledAtIso: nowIso,
    };
  };

  const verifyHard256mCeiling = async (): Promise<ContainerMemoryMetrics> => {
    const state = await inspectState();
    const metrics = await readMemoryMetrics();
    const expectedBytes = memoryLimitMb * 1024 * 1024;

    if (state.hostConfigMemory !== expectedBytes) {
      throw new Docker256mError(
        `Container HostConfig.Memory expected ${expectedBytes} bytes, got ${state.hostConfigMemory}`,
        { state, metrics },
      );
    }
    if (state.hostConfigMemorySwap !== expectedBytes) {
      throw new Docker256mError(
        `Container HostConfig.MemorySwap expected ${expectedBytes} bytes (zero swap), got ${state.hostConfigMemorySwap}`,
        { state, metrics },
      );
    }
    if (metrics.memoryMaxBytes !== expectedBytes) {
      throw new Docker256mError(
        `Container cgroup memory.max expected ${expectedBytes} bytes, got ${metrics.memoryMaxBytes}`,
        { state, metrics },
      );
    }
    if (metrics.memorySwapUncapped === true) {
      throw new Docker256mError(
        'Container cgroup memory.swap.max is uncapped ("max"), expected 0 bytes',
        { state, metrics },
      );
    }
    if (metrics.memorySwapMaxBytes !== null && metrics.memorySwapMaxBytes !== 0) {
      throw new Docker256mError(
        `Container cgroup memory.swap.max expected 0 bytes, got ${metrics.memorySwapMaxBytes}`,
        { state, metrics },
      );
    }

    return metrics;
  };

  const stop = async (): Promise<Docker256mStopReport> => {
    if (stopped) {
      return {
        containerId,
        oomKilled: false,
        exitCode: 0,
        finalMetrics: null,
        peakBytesObserved: maxObservedPeak,
        logsTail: '',
      };
    }
    stopped = true;

    let finalState: ContainerInspectState | null = null;
    let finalMetrics: ContainerMemoryMetrics | null = null;
    let logsTail = '';

    try {
      finalState = await inspectState();
    } catch {
      // Container might already be gone
    }
    try {
      finalMetrics = await readMemoryMetrics();
    } catch {
      // Container might already have exited
    }
    try {
      logsTail = await logs(100);
    } catch {
      // Best-effort log capture
    }

    activeDocker256mContainers.delete(containerId);
    try {
      await execFileAsync('docker', ['rm', '-f', '-v', containerId], { timeout: 20_000 });
    } catch {
      // Ignore already removed
    }

    if (ownsDataDir && dataDir !== null && !preserveDataDir) {
      activeTempDirs.delete(dataDir);
      await removeTempDirWithFallback(dataDir);
    }

    return {
      containerId,
      oomKilled: finalState?.oomKilled ?? false,
      exitCode: finalState?.exitCode ?? 0,
      finalMetrics,
      peakBytesObserved: maxObservedPeak,
      logsTail,
    };
  };

  try {
    const initialInspect = await inspectState();
    let hostPort: number | null = null;
    let baseUrl: string | null = null;

    if (opts.containerPort !== undefined) {
      const portOut = await runDockerCmd(
        ['port', containerId, `${opts.containerPort}/tcp`],
        10_000,
      );
      const match = /127\.0\.0\.1:(\d+)/.exec(portOut.stdout);
      if (match === null || match[1] === undefined) {
        throw new Docker256mError(
          `Failed parsing published port for ${opts.containerPort}/tcp: "${portOut.stdout.trim()}"`,
        );
      }
      hostPort = Number.parseInt(match[1], 10);
      baseUrl = `http://127.0.0.1:${hostPort}`;
    }

    if (opts.healthCheck !== undefined && opts.healthCheck !== 'none') {
      if (baseUrl === null) {
        throw new Docker256mError('healthCheck requires containerPort to be set');
      }
      const expectedStatus = opts.healthCheck.expectedStatus ?? 200;
      const timeoutMs = opts.healthCheck.timeoutMs ?? 30_000;
      const healthUrl = `${baseUrl}${opts.healthCheck.path.startsWith('/') ? opts.healthCheck.path : `/${opts.healthCheck.path}`}`;
      const deadline = Date.now() + timeoutMs;
      let healthy = false;

      while (Date.now() < deadline) {
        try {
          const res = await fetch(healthUrl, {
            signal: AbortSignal.timeout(Math.min(1_500, Math.max(100, deadline - Date.now()))),
          });
          if (res.status === expectedStatus) {
            healthy = true;
            break;
          }
        } catch {
          // Still starting
        }

        const state = await inspectState();
        if (!state.running) {
          const logTail = await logs(100);
          throw new Docker256mError(
            `Container ${containerName} exited during startup (exitCode=${state.exitCode}, oomKilled=${String(state.oomKilled)}).\nLogs:\n${logTail}`,
            { state, logTail },
          );
        }
        await sleep(200);
      }

      if (!healthy) {
        const logTail = await logs(100);
        throw new Docker256mError(
          `Container ${containerName} failed health check ${healthUrl} within ${timeoutMs} ms.\nLogs:\n${logTail}`,
          { logTail },
        );
      }
    }

    return {
      containerId,
      fullContainerId: initialInspect.fullId,
      containerName,
      image: opts.image,
      hostPort,
      baseUrl,
      dataDir,
      readMemoryMetrics,
      inspectState,
      verifyHard256mCeiling,
      logs,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

export async function startRatataDocker256m(
  opts: RatataDocker256mOptions = {},
): Promise<RatataDocker256mInstance> {
  const image = opts.image ?? 'ratata:e2e';
  const exists = await dockerImageExists(image);
  if (!exists) {
    if (opts.buildIfMissing) {
      await buildRatataDockerImage({ tag: image, repoRoot: opts.repoRoot });
    } else {
      throw new Docker256mError(
        `Docker image '${image}' is not built yet. Run \`docker build -t ${image} .\` or pass buildIfMissing: true.`,
      );
    }
  }

  const containerPort = opts.containerPort ?? 8080;
  const adminEmail = opts.adminEmail ?? 'admin@ratata.test';
  const adminPassword = opts.adminPassword ?? 'RatataE2E!256mPass';
  const encryptionKey = opts.encryptionKey ?? randomBytes(32).toString('hex');

  const env: Record<string, string> = {
    RATATA_BIND: `0.0.0.0:${containerPort}`,
    RATATA_DATA_DIR: '/data',
    RATATA_ADMIN_EMAIL: adminEmail,
    RATATA_ADMIN_PASSWORD: adminPassword,
    RATATA_ENCRYPTION_KEY: encryptionKey,
    MIMALLOC_PURGE_DELAY: '100',
    ...(opts.s3 !== undefined
      ? {
          RATATA_S3_ENDPOINT: opts.s3.endpoint,
          RATATA_S3_BUCKET: opts.s3.bucket,
          RATATA_S3_ACCESS_KEY: opts.s3.accessKey,
          RATATA_S3_SECRET_KEY: opts.s3.secretKey,
        }
      : {}),
    ...(opts.extraEnv ?? {}),
  };

  const container = await startDocker256mContainer({
    image,
    memoryLimitMb: 256,
    cpus: '1',
    containerPort,
    dataDir: opts.dataDir,
    mountDataVolume: true,
    preserveDataDir: opts.preserveDataDir ?? false,
    env,
    network: opts.network,
    addHostGateway: true,
    healthCheck: {
      path: '/healthz',
      expectedStatus: 200,
      timeoutMs: opts.readyTimeoutMs ?? 30_000,
    },
  });

  if (container.baseUrl === null || container.hostPort === null || container.dataDir === null) {
    await container.stop();
    throw new Docker256mError('Ratata 256MB container missing published port or dataDir');
  }

  return {
    ...container,
    baseUrl: container.baseUrl,
    hostPort: container.hostPort,
    dataDir: container.dataDir,
    adminEmail,
    adminPassword,
    encryptionKey,
  };
}
