/**
 * Tier 1 tests: `pacing` config block (continuous-mode-papercuts-w4 task 7.2).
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

function withPacing(pacing: unknown): Record<string, unknown> {
  return { ...VALID_BASE, pacing };
}

describe('validateConfig: pacing block', () => {
  it('gives no pacing key when the block is absent', () => {
    const cfg = validateConfig({ ...VALID_BASE });
    expect('pacing' in cfg).toBe(false);
  });

  it('defaults both thresholds to 0.9 when only pacingFilePath is set', () => {
    const cfg = validateConfig(withPacing({ pacingFilePath: '/tmp/usage.json' }));
    expect(cfg.pacing).toEqual({ pacingFilePath: '/tmp/usage.json', pauseAt5h: 0.9, pauseAt7d: 0.9 });
  });

  it('keeps explicit thresholds', () => {
    const cfg = validateConfig(
      withPacing({ pacingFilePath: '/tmp/usage.json', pauseAt5h: 0.8, pauseAt7d: 0.75 }),
    );
    expect(cfg.pacing).toEqual({ pacingFilePath: '/tmp/usage.json', pauseAt5h: 0.8, pauseAt7d: 0.75 });
  });

  it('accepts a threshold of exactly 1', () => {
    const cfg = validateConfig(withPacing({ pacingFilePath: '/tmp/usage.json', pauseAt5h: 1 }));
    expect(cfg.pacing?.pauseAt5h).toBe(1);
  });

  it('throws when pacing is not an object', () => {
    expect(() => validateConfig(withPacing(1))).toThrow(FatalError);
    expect(() => validateConfig(withPacing(1))).toThrow('Invalid "pacing": must be an object');
  });

  it('throws when pacingFilePath is missing', () => {
    expect(() => validateConfig(withPacing({}))).toThrow(
      'Invalid "pacing.pacingFilePath": must be a non-empty string',
    );
  });

  it('throws when pacingFilePath is empty', () => {
    expect(() => validateConfig(withPacing({ pacingFilePath: '' }))).toThrow(
      'Invalid "pacing.pacingFilePath": must be a non-empty string',
    );
  });

  it.each([0, 1.1, '0.5'])('throws for pauseAt5h = %j', (value) => {
    expect(() => validateConfig(withPacing({ pacingFilePath: '/tmp/u.json', pauseAt5h: value }))).toThrow(
      'Invalid "pacing.pauseAt5h": must be a number above 0 and not above 1',
    );
  });

  it.each([0, 1.1, '0.5'])('throws for pauseAt7d = %j', (value) => {
    expect(() => validateConfig(withPacing({ pacingFilePath: '/tmp/u.json', pauseAt7d: value }))).toThrow(
      'Invalid "pacing.pauseAt7d": must be a number above 0 and not above 1',
    );
  });

  it('classifies a changed pacing block as reloadable', () => {
    const old = validateConfig(withPacing({ pacingFilePath: '/tmp/usage.json' }));
    const next = validateConfig(withPacing({ pacingFilePath: '/tmp/usage.json', pauseAt5h: 0.8 }));
    const result = classifyConfigChange(old, next);
    expect(result.reloadable).toContain('pacing');
    expect(result.restartRequired).not.toContain('pacing');
  });
});
