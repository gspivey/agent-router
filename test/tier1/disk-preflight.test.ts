/**
 * Tier 1 tests: disk preflight (continuous-mode-papercuts-w3 task 1.1, design C1).
 * The statfs function is injected, so no real disk is read.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fc from 'fast-check';
import {
  BYTES_PER_GIB,
  DEFAULT_MIN_FREE_DISK_GB,
  checkDiskSpace,
  skipOneShotForDisk,
} from '../../src/disk-preflight.js';
import type { Logger } from '../../src/log.js';

function fakeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger;
}

function enoent(): Error {
  return Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
}

/** A statfs that reports `freeGib` GiB free (bsize 4096 so bavail is an integer count). */
function statfsWithFreeGib(freeGib: number) {
  const bsize = 4096;
  const bavail = (freeGib * BYTES_PER_GIB) / bsize;
  return (_dir: string) => ({ bavail, bsize });
}

describe('checkDiskSpace', () => {
  it('is ok when free space is above the threshold', () => {
    const r = checkDiskSpace({ dir: '/runs', minFreeDiskGb: 20, statfs: statfsWithFreeGib(30), log: fakeLogger() });
    expect(r).toEqual({ ok: true });
  });

  it('is not ok when free space is below the threshold', () => {
    const r = checkDiskSpace({ dir: '/runs', minFreeDiskGb: 20, statfs: statfsWithFreeGib(5), log: fakeLogger() });
    expect(r).toEqual({ ok: false, availableGb: 5, thresholdGb: 20 });
  });

  it('is ok without calling statfs when the threshold is 0', () => {
    const statfs = vi.fn(statfsWithFreeGib(0));
    const r = checkDiskSpace({ dir: '/runs', minFreeDiskGb: 0, statfs, log: fakeLogger() });
    expect(r).toEqual({ ok: true });
    expect(statfs).not.toHaveBeenCalled();
  });

  it('reads the nearest existing ancestor when the directory is missing', () => {
    const statfs = vi.fn((dir: string) => {
      if (dir === '/home/u/agent-runs') throw enoent();
      if (dir === '/home/u') throw enoent();
      return statfsWithFreeGib(5)(dir);
    });
    const r = checkDiskSpace({ dir: '/home/u/agent-runs', minFreeDiskGb: 20, statfs, log: fakeLogger() });
    expect(statfs.mock.calls.map((c) => c[0])).toEqual(['/home/u/agent-runs', '/home/u', '/home']);
    expect(r).toEqual({ ok: false, availableGb: 5, thresholdGb: 20 });
  });

  it('counts a non-ENOENT statfs error as failed with a null availableGb', () => {
    const statfs = () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };
    const r = checkDiskSpace({ dir: '/runs', minFreeDiskGb: 20, statfs, log: fakeLogger() });
    expect(r).toEqual({
      ok: false,
      availableGb: null,
      thresholdGb: 20,
      error: 'EACCES: permission denied',
    });
  });

  it('counts a failure on every ancestor as failed', () => {
    const statfs = () => {
      throw enoent();
    };
    const r = checkDiskSpace({ dir: '/a/b', minFreeDiskGb: 20, statfs, log: fakeLogger() });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.availableGb).toBeNull();
      expect(r.error).toContain('ENOENT');
    }
  });

  it('rounds the available space down to two decimals', () => {
    // 19.999 GiB free: must read 19.99, never 20.
    const bsize = 4096;
    const bavail = (19.999 * BYTES_PER_GIB) / bsize;
    const r = checkDiskSpace({
      dir: '/runs',
      minFreeDiskGb: 20,
      statfs: () => ({ bavail, bsize }),
      log: fakeLogger(),
    });
    expect(r).toEqual({ ok: false, availableGb: 19.99, thresholdGb: 20 });
  });

  it('exports the default threshold of 20 GiB', () => {
    expect(DEFAULT_MIN_FREE_DISK_GB).toBe(20);
    expect(BYTES_PER_GIB).toBe(1073741824);
  });

  it('property: ok exactly when bavail * bsize meets the threshold', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.constantFrom(512, 4096, 65536),
        fc.integer({ min: 1, max: 1000 }),
        (bavail, bsize, minFreeDiskGb) => {
          const r = checkDiskSpace({
            dir: '/runs',
            minFreeDiskGb,
            statfs: () => ({ bavail, bsize }),
            log: fakeLogger(),
          });
          const freeBytes = bavail * bsize;
          const enough = freeBytes >= minFreeDiskGb * BYTES_PER_GIB;
          expect(r.ok).toBe(enough);
          if (!r.ok) {
            expect(r.availableGb).not.toBeNull();
            expect(r.availableGb as number).toBeGreaterThanOrEqual(0);
            expect(r.availableGb as number).toBeLessThan(r.thresholdGb);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('skipOneShotForDisk', () => {
  it('logs a warning and returns true when the disk is low', () => {
    const log = fakeLogger();
    const skipped = skipOneShotForDisk({
      dir: '/runs',
      minFreeDiskGb: 20,
      statfs: statfsWithFreeGib(5),
      log,
      repo: 'acme/api',
    });
    expect(skipped).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'one-shot cron skipped: disk low or unreadable',
      expect.objectContaining({ repo: 'acme/api', availableGb: 5, thresholdGb: 20 }),
    );
  });

  it('returns true and logs the error when the free space cannot be read', () => {
    const log = fakeLogger();
    const skipped = skipOneShotForDisk({
      dir: '/runs',
      minFreeDiskGb: 20,
      statfs: () => {
        throw Object.assign(new Error('EIO: io error'), { code: 'EIO' });
      },
      log,
      repo: 'acme/api',
    });
    expect(skipped).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      'one-shot cron skipped: disk low or unreadable',
      expect.objectContaining({ repo: 'acme/api', availableGb: null, error: 'EIO: io error' }),
    );
  });

  it('returns false and logs nothing when the disk has enough space', () => {
    const log = fakeLogger();
    const skipped = skipOneShotForDisk({
      dir: '/runs',
      minFreeDiskGb: 20,
      statfs: statfsWithFreeGib(30),
      log,
      repo: 'acme/api',
    });
    expect(skipped).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
