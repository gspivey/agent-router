/**
 * Tier 1 tests for the optional `sessionTimeout.turnEndCloseMinutes` field (task 1.2, C1).
 *
 * The field is present only when the config sets it; otherwise it stays unset and
 * the session manager reads TURN_END_CLOSE_DEFAULT_MINUTES (6).
 *
 * Requirements: 1.8
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig } from '../../src/config.js';
import { FatalError } from '../../src/errors.js';
import { TURN_END_CLOSE_DEFAULT_MINUTES } from '../../src/session-mgr.js';

function createExecutable(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-end-close-'));
  const file = path.join(dir, 'kiro');
  fs.writeFileSync(file, '#!/bin/sh\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function validConfig(sessionTimeout?: unknown): Record<string, unknown> {
  return {
    port: 3000,
    webhookSecret: 'test-secret',
    kiroPath: createExecutable(),
    rateLimit: { perPRSeconds: 60 },
    repos: [{ owner: 'myorg', name: 'myrepo' }],
    cron: [],
    ...(sessionTimeout !== undefined ? { sessionTimeout } : {}),
  };
}

describe('sessionTimeout.turnEndCloseMinutes', () => {
  it('testTurnEndCloseMinutesAbsentLeavesFieldUnset', () => {
    const result = validateConfig(validConfig({ inactivityMinutes: 5 }));
    expect(result.sessionTimeout.turnEndCloseMinutes).toBeUndefined();
    expect('turnEndCloseMinutes' in result.sessionTimeout).toBe(false);
  });

  it('accepts an explicit non-negative integer, including 0', () => {
    expect(validateConfig(validConfig({ turnEndCloseMinutes: 10 })).sessionTimeout.turnEndCloseMinutes).toBe(10);
    expect(validateConfig(validConfig({ turnEndCloseMinutes: 0 })).sessionTimeout.turnEndCloseMinutes).toBe(0);
  });

  it('testNegativeTurnEndCloseMinutesRejected', () => {
    expect(() => validateConfig(validConfig({ turnEndCloseMinutes: -1 }))).toThrow(FatalError);
    expect(() => validateConfig(validConfig({ turnEndCloseMinutes: -1 }))).toThrow(/turnEndCloseMinutes/);
  });

  it('testNonIntegerTurnEndCloseMinutesRejected', () => {
    expect(() => validateConfig(validConfig({ turnEndCloseMinutes: 1.5 }))).toThrow(FatalError);
    expect(() => validateConfig(validConfig({ turnEndCloseMinutes: '6' }))).toThrow(FatalError);
  });

  it('exports the default of 6 minutes', () => {
    expect(TURN_END_CLOSE_DEFAULT_MINUTES).toBe(6);
  });
});
