/**
 * Tier 1 tests: top-level `minFreeDiskGb` in validateConfig (continuous-mode-papercuts-w3 task 1.1).
 */
import { describe, it, expect } from 'vitest';
import { validateConfig, classifyConfigChange } from '../../src/config.js';
import { FatalError } from '../../src/errors.js';

const VALID_BASE = {
  port: 3000,
  webhookSecret: 'secret',
  kiroPath: process.execPath,
  repos: [{ owner: 'myorg', name: 'myrepo' }],
  cron: [],
};

describe('validateConfig: minFreeDiskGb', () => {
  it('defaults to 20 when the key is omitted', () => {
    const cfg = validateConfig({ ...VALID_BASE });
    expect(cfg.minFreeDiskGb).toBe(20);
  });

  it('keeps 0, which disables the check', () => {
    const cfg = validateConfig({ ...VALID_BASE, minFreeDiskGb: 0 });
    expect(cfg.minFreeDiskGb).toBe(0);
  });

  it('keeps a fractional value', () => {
    const cfg = validateConfig({ ...VALID_BASE, minFreeDiskGb: 12.5 });
    expect(cfg.minFreeDiskGb).toBe(12.5);
  });

  it.each([-1, '20', null, Number.NaN])('throws the exact message for %j', (value) => {
    expect(() => validateConfig({ ...VALID_BASE, minFreeDiskGb: value })).toThrow(FatalError);
    expect(() => validateConfig({ ...VALID_BASE, minFreeDiskGb: value })).toThrow(
      'Invalid "minFreeDiskGb": must be a number at or above 0',
    );
  });

  it('is hot-reloadable, not a restart-required field', () => {
    const old = validateConfig({ ...VALID_BASE, minFreeDiskGb: 20 });
    const next = validateConfig({ ...VALID_BASE, minFreeDiskGb: 5 });
    const change = classifyConfigChange(old, next);
    expect(change.reloadable).toContain('minFreeDiskGb');
    expect(change.restartRequired).not.toContain('minFreeDiskGb');
  });
});
