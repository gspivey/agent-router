import fs from 'node:fs';
import type { Logger } from './log.js';

/** Value of `pauseAt5h` and `pauseAt7d` when a present `pacing` block omits them. */
export const DEFAULT_PACING_THRESHOLD = 0.9;
/** A `t` more than this many seconds before now makes the pacing file stale. */
export const PACING_FILE_MAX_AGE_SECONDS = 1800;
/** A `t` up to this many seconds after now still counts as fresh (clock skew, fractional time). */
export const PACING_FUTURE_TOLERANCE_SECONDS = 60;

/** Parsed contents of the owner's usage file. Fractions run from 0 to 1. */
export interface PacingState {
  t: number;
  pct_5h: number;
  pct_7d: number;
}

export interface PacingThresholds {
  pauseAt5h: number;
  pauseAt7d: number;
}

export type PacingDecision = 'blocked' | 'released';

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Reads and validates the pacing file. Every file-derived problem (unreadable,
 * invalid JSON, wrong field types, stale `t`) logs a warning and returns null.
 * Never throws.
 */
export function loadPacingState(filePath: string, nowSec: number, log: Logger): PacingState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    log.warn('pacing file unreadable', { path: filePath });
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn('pacing file is not valid JSON', { path: filePath });
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    log.warn('pacing file lacks numeric t, pct_5h or pct_7d', { path: filePath });
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const t = record['t'];
  const pct5h = record['pct_5h'];
  const pct7d = record['pct_7d'];
  if (!isFiniteNumber(t) || !isFiniteNumber(pct5h) || !isFiniteNumber(pct7d)) {
    log.warn('pacing file lacks numeric t, pct_5h or pct_7d', { path: filePath });
    return null;
  }

  if (t - nowSec > PACING_FUTURE_TOLERANCE_SECONDS || nowSec - t > PACING_FILE_MAX_AGE_SECONDS) {
    log.warn('pacing file is stale', { path: filePath });
    return null;
  }

  return { t, pct_5h: pct5h, pct_7d: pct7d };
}

/**
 * Pure threshold comparison. Blocked when either window is at or above its
 * threshold; a missing state (no usable file) releases the gate.
 */
export function isPacingBlocked(state: PacingState | null, thresholds: PacingThresholds): PacingDecision {
  if (state === null) {
    return 'released';
  }
  if (state.pct_5h >= thresholds.pauseAt5h || state.pct_7d >= thresholds.pauseAt7d) {
    return 'blocked';
  }
  return 'released';
}
