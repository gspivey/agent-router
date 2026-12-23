import type { SessionMeta } from './session-files.js';

/** Number of newest terminal sessions that must all be `failed` to block re-fire. */
export const REPEATED_FAILURE_WINDOW = 3;

/** Termination reasons that a cron re-fire may recover from. */
const RECOVERABLE_TIMEOUTS: ReadonlySet<string> = new Set([
  'timeout_inactivity',
  'timeout_max_lifetime',
]);

/**
 * True when the newest REPEATED_FAILURE_WINDOW terminal sessions are all `failed`.
 * `recentTerminal` must be newest-first and must not contain `active` sessions.
 */
export function isRepeatedFailure(recentTerminal: readonly SessionMeta[]): boolean {
  const newest = recentTerminal.slice(0, REPEATED_FAILURE_WINDOW);
  return newest.length === REPEATED_FAILURE_WINDOW && newest.every((s) => s.status === 'failed');
}

/**
 * Pure guard: may a cron job re-fire given the repo's terminal sessions?
 *
 * `recentTerminal` is newest-first. Allowed when there is no history, when the
 * newest session is `completed` or `abandoned`, or when it is `failed` with a
 * timeout reason — unless the newest three are all `failed`. `failed` with any
 * other reason blocks, and so does `active` (callers normally filter it out first).
 */
export function canCronRefire(recentTerminal: readonly SessionMeta[]): boolean {
  const last = recentTerminal[0];
  if (last === undefined) return true;
  if (isRepeatedFailure(recentTerminal)) return false;
  switch (last.status) {
    case 'completed':
    case 'abandoned':
    case 'blocked':
      return true;
    case 'failed':
      return last.termination_reason !== undefined && RECOVERABLE_TIMEOUTS.has(last.termination_reason);
    default:
      return false;
  }
}
