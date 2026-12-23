/**
 * Tier 1 tests: pacing gate helpers (continuous-mode-papercuts-w4 task 7.1).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadPacingState,
  isPacingBlocked,
  DEFAULT_PACING_THRESHOLD,
  PACING_FILE_MAX_AGE_SECONDS,
  PACING_FUTURE_TOLERANCE_SECONDS,
} from '../../src/pacing-gate.js';
import type { Logger } from '../../src/log.js';

interface Warning {
  msg: string;
  fields: Record<string, unknown> | undefined;
}

function captureLogger(): { log: Logger; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const log: Logger = {
    debug: () => {},
    info: () => {},
    warn: (msg, fields) => {
      warnings.push({ msg, fields });
    },
    error: () => {},
    child: () => log,
  };
  return { log, warnings };
}

const NOW = 1_700_000_000;

describe('pacing-gate helpers', () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pacing-gate-'));
    filePath = path.join(dir, 'usage.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(content: string): void {
    fs.writeFileSync(filePath, content);
  }

  function writeObj(obj: Record<string, unknown>): void {
    write(JSON.stringify(obj));
  }

  it('exports the documented constants', () => {
    expect(DEFAULT_PACING_THRESHOLD).toBe(0.9);
    expect(PACING_FILE_MAX_AGE_SECONDS).toBe(1800);
    expect(PACING_FUTURE_TOLERANCE_SECONDS).toBe(60);
  });

  describe('loadPacingState', () => {
    it('returns the state for a fresh valid file', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW, pct_5h: 0.25, pct_7d: 0.4 });
      expect(loadPacingState(filePath, NOW, log)).toEqual({ t: NOW, pct_5h: 0.25, pct_7d: 0.4 });
      expect(warnings).toEqual([]);
    });

    it('returns null and warns when the file is missing', () => {
      const { log, warnings } = captureLogger();
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.msg).toBe('pacing file unreadable');
      expect(warnings[0]!.fields).toEqual({ path: filePath });
    });

    it('returns null and warns when the JSON is invalid', () => {
      const { log, warnings } = captureLogger();
      write('{not json');
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file is not valid JSON']);
    });

    it('returns null and warns when the top-level value is not an object', () => {
      const { log, warnings } = captureLogger();
      write('[1, 2, 3]');
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file lacks numeric t, pct_5h or pct_7d']);
    });

    it.each([
      ['t', { pct_5h: 0.1, pct_7d: 0.1 }],
      ['pct_5h', { t: NOW, pct_7d: 0.1 }],
      ['pct_7d', { t: NOW, pct_5h: 0.1 }],
    ])('returns null and warns when %s is missing', (_field, obj) => {
      const { log, warnings } = captureLogger();
      writeObj(obj);
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file lacks numeric t, pct_5h or pct_7d']);
    });

    it('returns null and warns when a field is a string', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW, pct_5h: '0.5', pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file lacks numeric t, pct_5h or pct_7d']);
    });

    it('treats t exactly at the max age as fresh', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW - PACING_FILE_MAX_AGE_SECONDS, pct_5h: 0.1, pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).not.toBeNull();
      expect(warnings).toEqual([]);
    });

    it('returns null and warns when t is one second older than the max age', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW - PACING_FILE_MAX_AGE_SECONDS - 1, pct_5h: 0.1, pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file is stale']);
    });

    it('accepts t one second in the future', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW + 1, pct_5h: 0.1, pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).not.toBeNull();
      expect(warnings).toEqual([]);
    });

    it('returns null and warns when t is 61 seconds in the future', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW + PACING_FUTURE_TOLERANCE_SECONDS + 1, pct_5h: 0.1, pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).toBeNull();
      expect(warnings.map((w) => w.msg)).toEqual(['pacing file is stale']);
    });

    it('accepts a fractional t 0.4 seconds past nowSec', () => {
      const { log, warnings } = captureLogger();
      writeObj({ t: NOW + 0.4, pct_5h: 0.1, pct_7d: 0.1 });
      expect(loadPacingState(filePath, NOW, log)).toEqual({ t: NOW + 0.4, pct_5h: 0.1, pct_7d: 0.1 });
      expect(warnings).toEqual([]);
    });
  });

  describe('isPacingBlocked', () => {
    const thresholds = { pauseAt5h: 0.9, pauseAt7d: 0.9 };

    it('blocks when pct_5h equals its threshold', () => {
      expect(isPacingBlocked({ t: NOW, pct_5h: 0.9, pct_7d: 0.1 }, thresholds)).toBe('blocked');
    });

    it('blocks when pct_7d alone is above its threshold', () => {
      expect(isPacingBlocked({ t: NOW, pct_5h: 0.1, pct_7d: 0.95 }, thresholds)).toBe('blocked');
    });

    it('releases when both windows are below their thresholds', () => {
      expect(isPacingBlocked({ t: NOW, pct_5h: 0.5, pct_7d: 0.5 }, thresholds)).toBe('released');
    });

    it('releases for a null state', () => {
      expect(isPacingBlocked(null, thresholds)).toBe('released');
    });
  });
});
