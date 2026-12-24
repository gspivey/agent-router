/**
 * Pure formatting for `agent-router ls` continuous-run lines.
 *
 * Lives in `src/` (not `bin/agent-router.ts`) so tests can import it without running the CLI's
 * `main()`.
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · task 8.2
 */
import { continuousRunStopLabel } from './run-state-label.js';

/** The fields of a continuous-run DTO that the `ls` line shows. */
export interface ContinuousRunLine {
  repo: string;
  status: 'running' | 'stopped';
  /** `held_pacing` or `disk_low` while a running run is held by its gate. */
  phase?: string;
  stop_reason?: string;
  items_completed: number;
  current_session_id: string | null;
  started_at: number;
  stopped_at?: number;
}

/** Format a Unix-second timestamp as HH:MM local time. */
export function formatTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

/**
 * Pure: one `agent-router ls` line for a continuous run (no trailing newline). A held run shows
 * its hold (`held_pacing` or `disk_low`) in the stop-reason column.
 */
export function formatContinuousRunLine(run: ContinuousRunLine): string {
  const statusLabel = run.status === 'running' ? 'RUNNING' : 'STOPPED';
  const itemsLabel = `${run.items_completed} item${run.items_completed === 1 ? '' : 's'} completed`;
  const sessionLabel = run.current_session_id !== null
    ? `session ${run.current_session_id.slice(0, 8)}`
    : '';
  const timeLabel = run.status === 'running'
    ? `since ${formatTime(run.started_at)}`
    : run.stopped_at !== undefined
      ? `stopped ${formatTime(run.stopped_at)}`
      : '';
  const stopLabel = continuousRunStopLabel(run);
  const stopReasonLabel = stopLabel !== '' ? `  ${stopLabel}` : '';

  return [
    `  ${run.repo.padEnd(30)}`,
    statusLabel.padEnd(10),
    stopReasonLabel.padEnd(24),
    itemsLabel.padEnd(22),
    sessionLabel.padEnd(20),
    timeLabel,
  ].join(' ').trimEnd();
}
