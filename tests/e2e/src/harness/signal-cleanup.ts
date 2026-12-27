const syncCleanups = new Set<() => void>();
let hooksInstalled = false;
let cleanupExecuted = false;

export function runAllSyncCleanups(): void {
  if (cleanupExecuted) {
    return;
  }
  cleanupExecuted = true;
  for (const fn of syncCleanups) {
    try {
      fn();
    } catch {
      // Best-effort synchronous cleanup on process exit or signal termination
    }
  }
}

function handleTerminationSignal(exitCode: number): void {
  runAllSyncCleanups();
  process.exit(exitCode);
}

export function ensureSignalCleanupHooks(): void {
  if (hooksInstalled) {
    return;
  }
  hooksInstalled = true;

  process.on('exit', () => {
    runAllSyncCleanups();
  });

  process.on('SIGINT', () => {
    handleTerminationSignal(130);
  });

  process.on('SIGTERM', () => {
    handleTerminationSignal(143);
  });
}

export function registerSyncCleanup(cleanup: () => void): void {
  syncCleanups.add(cleanup);
  ensureSignalCleanupHooks();
}

export function resetCleanupExecutedForTesting(): void {
  cleanupExecuted = false;
}
