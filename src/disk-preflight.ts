/**
 * Disk preflight for continuous mode (continuous-mode-papercuts-w3 task 1.1, design C1).
 *
 * Before the daemon spawns an agent session it checks the free space of the agent-runs
 * directory. A failed check (low space, or space that cannot be read) holds the spawn.
 * The functions take an injected `statfs` so the logic is testable without a real disk.
 */
import * as path from 'node:path';
import type { Logger } from './log.js';

export const DEFAULT_MIN_FREE_DISK_GB = 20;
export const BYTES_PER_GIB = 1_073_741_824;
export const DISK_RECHECK_INTERVAL_S = 600;

export type DiskCheck =
  | { ok: true }
  | { ok: false; availableGb: number | null; thresholdGb: number; error?: string };

/** `fs.statfsSync` satisfies this shape. */
export type StatfsFn = (dir: string) => { bavail: number; bsize: number };

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Round down (never up) to two decimals, so 19.999 GiB reads as 19.99. */
function floorToHundredths(value: number): number {
  return Math.floor(value * 100) / 100;
}

/**
 * Check the free space of `dir` against `minFreeDiskGb` (gibibytes). A threshold of 0
 * disables the check. A missing directory (ENOENT) is read through its nearest existing
 * ancestor, which lives on the same filesystem. Any other error, or every ancestor failing,
 * is a failed check with `availableGb` null, never an ok.
 */
export function checkDiskSpace(deps: {
  dir: string;
  minFreeDiskGb: number;
  statfs: StatfsFn;
  log: Logger;
}): DiskCheck {
  const { dir, minFreeDiskGb, statfs } = deps;
  if (minFreeDiskGb === 0) {
    return { ok: true };
  }
  const thresholdGb = minFreeDiskGb;

  let current = dir;
  for (;;) {
    let stats: { bavail: number; bsize: number };
    try {
      stats = statfs(current);
    } catch (err: unknown) {
      const parent = path.dirname(current);
      if (errorCode(err) === 'ENOENT' && parent !== current) {
        current = parent;
        continue;
      }
      return { ok: false, availableGb: null, thresholdGb, error: errorMessage(err) };
    }

    const freeBytes = stats.bavail * stats.bsize;
    const availableGb = floorToHundredths(freeBytes / BYTES_PER_GIB);
    if (freeBytes >= minFreeDiskGb * BYTES_PER_GIB) {
      return { ok: true };
    }
    return { ok: false, availableGb, thresholdGb };
  }
}

/**
 * One-shot cron gate. Returns `true` when the fire must be skipped (low or unreadable disk),
 * after logging a warning. A one-shot fire has no run to hold, so it is simply skipped.
 */
export function skipOneShotForDisk(deps: {
  dir: string;
  minFreeDiskGb: number;
  statfs: StatfsFn;
  log: Logger;
  repo: string;
}): boolean {
  const result = checkDiskSpace(deps);
  if (result.ok) {
    return false;
  }
  deps.log.warn('one-shot cron skipped: disk low or unreadable', {
    repo: deps.repo,
    availableGb: result.availableGb,
    thresholdGb: result.thresholdGb,
    error: result.error,
  });
  return true;
}
