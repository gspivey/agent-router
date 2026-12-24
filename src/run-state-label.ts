/**
 * Pure labels for a continuous run's state, shown by `agent-router ls` and `cron list`
 * (continuous-mode-papercuts-w3 task 3.1).
 *
 * Lives in `src/` so tests can import it without running the CLI's `main()`.
 */

/** The fields of a continuous-run DTO that the labels read. */
export interface RunStateFields {
  status: 'running' | 'stopped';
  /** Set only while a running run is held (`disk_low`, `held_pacing`). */
  phase?: string;
  stop_reason?: string;
}

/**
 * The state of a repo's continuous run: `-` with no run, `disk_low` while a running run is held
 * for disk space, `running` for any other running run, and `stopped (<reason>)` once stopped.
 */
export function runStateLabel(run: RunStateFields | null | undefined): string {
  if (run === null || run === undefined) return '-';
  if (run.status === 'running') return run.phase === 'disk_low' ? 'disk_low' : 'running';
  return run.stop_reason !== undefined ? `stopped (${run.stop_reason})` : 'stopped';
}

/**
 * The stop-reason column of a continuous run in `ls`: the stop reason when the run is stopped,
 * else the hold phase of a running run that is held (`disk_low` or `held_pacing`), else `''`.
 */
export function continuousRunStopLabel(run: { phase?: string; stop_reason?: string }): string {
  if (run.stop_reason !== undefined) return run.stop_reason;
  if (run.phase === 'disk_low' || run.phase === 'held_pacing') return run.phase;
  return '';
}
