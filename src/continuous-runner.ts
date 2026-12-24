/**
 * Continuous mode runner.
 *
 * When a repo has `continuous: true` in its config, cron fires initiate a
 * _continuous run_ instead of a single one-shot session. After each merged
 * session leaves the registry, the runner fetches the ROADMAP, picks the next
 * unchecked item, and spawns a fresh session — eliminating idle gaps between
 * cron ticks.
 *
 * Spec: .kiro/specs/continuous-mode/ · tasks 1.3
 */

import * as fs from 'node:fs';
import type { Logger } from './log.js';
import type { AgentRouterConfig, CronConfig, RepoConfig } from './config.js';
import type { SessionManager } from './session-mgr.js';
import { AGENT_END_REASON_TURN_END } from './session-mgr.js';
import type { GitHubClient } from './github.js';
import { GitHubApiError } from './github.js';
import { parseRoadmap, pickFirstOpenItem, unnamedOpenTasks } from './roadmap.js';
import type { RoadmapTask } from './roadmap.js';
import { composeCronPrompt } from './prompt.js';
import { isPacingBlocked, loadPacingState } from './pacing-gate.js';
import { deriveHolds, isRepeatBlocked } from './holds.js';
import { BLOCKED_STATUS } from './session-files.js';
import type { SessionFiles } from './session-files.js';
import {
  checkDiskSpace,
  DEFAULT_MIN_FREE_DISK_GB,
  DISK_RECHECK_INTERVAL_S,
} from './disk-preflight.js';
import type { DiskCheck, StatfsFn } from './disk-preflight.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ContinuousRunStopReason =
  | 'operator_request'
  | 'queue_empty'
  | 'item_failed'
  | 'no_progress'
  | 'roadmap_fetch_failed'
  | 'repeated_failure'
  | 'all_held'
  | 'run_held'
  | 'repeat_blocked';

/** What started a run: a scheduled cron fire, or a manual `start-continuous` kick. */
export type RunOrigin = 'cron' | 'cli';

/**
 * Trigger logged per session spawn. `retry` marks a backoff spawn; it is never the run's origin.
 */
export type RunTrigger = RunOrigin | 'retry';

/** Backoff before retrying after a timed-out session: index = consecutive failures − 1. */
export const RETRY_BACKOFF_MINUTES: readonly number[] = [5, 15, 45];

/** Consecutive non-merged ends that stop a run with `repeated_failure`. */
export const REPEATED_FAILURE_LIMIT = 3;

/** Delay between pacing-gate re-checks of a held continuous run. */
export const PACING_CHECK_INTERVAL_MINUTES = 10;

/** Termination reasons that the runner retries instead of stopping on. */
const RETRYABLE_TERMINATIONS: ReadonlySet<string> = new Set([
  'timeout_inactivity',
  'timeout_max_lifetime',
]);

/**
 * Pure: whether the runner retries a session that ended with this reason. The exact
 * timeout reasons are retryable, and so is a turn-end close, whose reason is
 * `ended_without_report: <detail>` and so is matched by prefix (requirement 1.10).
 */
export function isRetryableTermination(reason: string): boolean {
  return RETRYABLE_TERMINATIONS.has(reason) || reason.startsWith(AGENT_END_REASON_TURN_END);
}

/**
 * Pure: delay before the retry that follows the given number of consecutive
 * failures (1-based). Uses `schedule` (milliseconds per slot) when provided.
 */
export function retryDelayMs(
  consecutiveFailures: number,
  schedule: readonly number[] = RETRY_BACKOFF_MINUTES.map((m) => m * 60_000),
): number {
  const index = Math.min(Math.max(consecutiveFailures, 1), schedule.length) - 1;
  return schedule[index] ?? 0;
}

/** Internal phase tracking for race-condition-safe stop handling. */
export type ContinuousRunPhase =
  | 'session_active'  // A session is running
  | 'pending'         // setTimeout(0) queued, waiting to fire
  | 'fetching'        // Awaiting GitHub ROADMAP fetch
  | 'spawning'        // Awaiting createSession
  | 'held_pacing'     // Spawn held by the pacing gate; re-checked every PACING_CHECK_INTERVAL_MINUTES
  | 'disk_low';       // Spawn held by the disk check; re-checked every DISK_RECHECK_INTERVAL_S

/** Why a held spawn waits: the disk check failed (low free space, or the free space cannot be read). */
export interface DiskHoldNotice {
  reason: 'disk_low';
  availableGb: number | null;
  thresholdGb: number;
  error?: string;
}

export interface ContinuousRunState {
  repo: string;
  cronName: string;
  promptFile: string;
  status: 'running' | 'stopped';
  phase: ContinuousRunPhase;
  /** What started the run (cron fire or CLI kick). Constant for the run's lifetime. */
  trigger: RunOrigin;
  stop_reason?: ContinuousRunStopReason;
  /** Set by requestStop; checked throughout _continueRun. */
  stopRequested: boolean;
  /** Merged sessions only. */
  items_completed: number;
  /** Non-merged ends since the last merge; reset on `merged`. */
  consecutive_failures: number;
  current_session_id: string | null;
  /** Number of unchecked items when current session started, for no-progress detection. */
  unchecked_count_at_spawn: number;
  /** True from the first disk hold until the next passed check; a hold notifies only when this is false. */
  disk_low_seen: boolean;
  started_at: number;   // Unix seconds
  stopped_at?: number;  // Unix seconds, set on stop
}

/** DTO returned by listRuns() — only REQ-4.2 fields, no internal tracking state. */
export interface ContinuousRunDTO {
  repo: string;
  status: 'running' | 'stopped';
  trigger: RunOrigin;
  stop_reason?: ContinuousRunStopReason;
  items_completed: number;
  current_session_id: string | null;
  started_at: number;
  stopped_at?: number;
  /** `held_pacing` or `disk_low` only while the run is running and held by that gate. */
  phase?: 'held_pacing' | 'disk_low';
}

export interface ContinuousRunner {
  /** Called by cron handler to initiate a new run. Async to handle createSession failures. */
  startRun(cronEntry: CronConfig, repoConfig: RepoConfig, trigger: RunOrigin): Promise<void>;
  /** Called by session-mgr when a session leaves the registry. */
  notifySessionEnded(sessionId: string, repo: string | undefined, reason: string): void;
  /** Request a graceful stop after the current item. */
  requestStop(repo: string): void;
  /** Returns the run state for a repo, or null if no run is active or recorded. */
  getRunState(repo: string): ContinuousRunState | null;
  /** All known runs (active and recently stopped), mapped to DTO for CLI output. */
  listRuns(): ContinuousRunDTO[];
  /** Called during daemon shutdown. Async to wait for in-flight continuations. */
  /**
   * Synchronously stop new starts: set the shutdown flag and clear every
   * pending timer, without awaiting anything (Requirement 8.4). Call before
   * abortStartingSessions and shutdown().
   */
  beginShutdown(): void;
  shutdown(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface ContinuousRunnerDeps {
  /** Read at call time so hot-reloaded repo config (ROADMAP path, base branch) applies. */
  getConfig: () => AgentRouterConfig;
  sessionMgr: SessionManager;
  /** Read for the hold derivation (`deriveHolds`) before each pick (papercuts W2, design C14). */
  sessionFiles: Pick<SessionFiles, 'listSessions' | 'readMeta'>;
  github: GitHubClient;
  log: Logger;
  /** Called when a run stops with `repeated_failure`. Later stop-notification items reuse it. */
  notify?: (repo: string, stopReason: ContinuousRunStopReason, lastSessionId: string) => void;
  /** Retry backoff in milliseconds per slot; defaults to RETRY_BACKOFF_MINUTES. Tests shorten it. */
  retryBackoffMs?: readonly number[];
  /** Free-space read for the disk gate; defaults to fs.statfsSync. Tests inject. */
  statfs?: StatfsFn;
  /** Called once per disk hold (not on re-checks that still find the disk low). */
  notifyHold?: (repo: string, hold: DiskHoldNotice) => void;
}

export function createContinuousRunner(deps: ContinuousRunnerDeps): ContinuousRunner {
  const { getConfig, sessionMgr, sessionFiles, github, log } = deps;
  const notify = deps.notify;
  const notifyHold = deps.notifyHold;
  const statfs: StatfsFn = deps.statfs ?? ((dir) => fs.statfsSync(dir));
  const retryBackoffMs = deps.retryBackoffMs ?? RETRY_BACKOFF_MINUTES.map((m) => m * 60_000);

  const runs = new Map<string, ContinuousRunState>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightContinuations = new Map<string, Promise<void>>();
  let shuttingDown = false;

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Open tasks with no `### <id>.` heading cannot be picked; warn about each so they are not skipped silently. */
  function _logUnnamedTasks(repo: string, tasks: readonly RoadmapTask[]): void {
    for (const task of unnamedOpenTasks(tasks)) {
      log.warn('Continuous runner: skipped ROADMAP task with no item heading', {
        repo,
        line: task.line + 1,
        task: task.text,
      });
    }
  }

  /**
   * The item a blocked session named, read from its meta. A read failure counts as no item, so no
   * repeat can match that end.
   */
  function _blockedItemOf(repo: string, sessionId: string): string | undefined {
    try {
      return sessionFiles.readMeta(sessionId).blocked?.item;
    } catch (err: unknown) {
      log.warn('Continuous runner: blocked session unreadable, treating as no item', {
        repo,
        session_id: sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Why a pick returned nothing: `all_held` when an open item exists but every one is held,
   * otherwise `queue_empty`. Only called when `pickFirstOpenItem` returned `null`.
   */
  function _unpickedStopReason(tasks: readonly RoadmapTask[]): ContinuousRunStopReason {
    return tasks.some((t) => !t.checked && t.item !== undefined) ? 'all_held' : 'queue_empty';
  }

  function _stopRun(repo: string, stopReason: ContinuousRunStopReason): void {
    const state = runs.get(repo);
    if (state === undefined) return;
    state.status = 'stopped';
    state.stop_reason = stopReason;
    state.stopped_at = Math.floor(Date.now() / 1000);

    const logFn =
      stopReason === 'item_failed' ||
      stopReason === 'no_progress' ||
      stopReason === 'roadmap_fetch_failed' ||
      stopReason === 'repeated_failure' ||
      stopReason === 'all_held' ||
      stopReason === 'run_held' ||
      stopReason === 'repeat_blocked'
        ? log.warn.bind(log)
        : log.info.bind(log);

    logFn('Continuous run stopped', {
      repo,
      stop_reason: stopReason,
      items_completed: state.items_completed,
    });
  }

  /** Queues _continueRun after delayMs. The timer is cleared by requestStop in the pending phase. */
  function _scheduleContinuation(
    repo: string,
    state: ContinuousRunState,
    delayMs: number,
    retry: boolean,
    afterBlocked = false,
  ): void {
    state.phase = 'pending';
    const timer = setTimeout(() => {
      void _continueRun(repo, { retry, afterBlocked });
    }, delayMs);
    pendingTimers.set(repo, timer);
  }

  /**
   * True when the pacing gate blocks the next spawn for this repo. Reads the current config on every
   * call (a cron entry's startup `repoConfig` can be stale). Opencode repos are exempt: their
   * gate command runs locally and the pacing file does not apply to them.
   */
  function _pacingBlocked(repo: string): boolean {
    const config = getConfig();
    const pacing = config.pacing;
    if (pacing === undefined) return false;
    const repoConfig = config.repos.find((r) => `${r.owner}/${r.name}` === repo);
    if (repoConfig?.adapter?.type === 'opencode') return false;
    const state = loadPacingState(pacing.pacingFilePath, Math.floor(Date.now() / 1000), log);
    return isPacingBlocked(state, pacing) === 'blocked';
  }

  /** Holds a run before its spawn: no session, phase `held_pacing`, re-check via a retry continuation. */
  function _holdForPacing(repo: string, state: ContinuousRunState): void {
    state.phase = 'held_pacing';
    log.info('Continuous runner: spawn held by pacing gate', {
      repo,
      recheck_minutes: PACING_CHECK_INTERVAL_MINUTES,
    });
    const timer = setTimeout(() => {
      void _continueRun(repo, { retry: true });
    }, PACING_CHECK_INTERVAL_MINUTES * 60_000);
    pendingTimers.set(repo, timer);
  }

  /**
   * Holds a run before its spawn on a low or unreadable disk: no session, phase `disk_low`, one
   * notification per hold (none on re-checks that still find the disk low), re-check after
   * DISK_RECHECK_INTERVAL_S through a retry continuation.
   */
  function _holdForDisk(repo: string, state: ContinuousRunState, check: Extract<DiskCheck, { ok: false }>): void {
    state.phase = 'disk_low';
    const fields = {
      repo,
      availableGb: check.availableGb,
      thresholdGb: check.thresholdGb,
      ...(check.error !== undefined ? { error: check.error } : {}),
    };
    if (state.disk_low_seen) {
      log.info('Continuous runner: spawn still held, disk low or unreadable', fields);
    } else {
      state.disk_low_seen = true;
      log.warn('Continuous runner: spawn held, disk low or unreadable', fields);
      notifyHold?.(repo, {
        reason: 'disk_low',
        availableGb: check.availableGb,
        thresholdGb: check.thresholdGb,
        ...(check.error !== undefined ? { error: check.error } : {}),
      });
    }
    const timer = setTimeout(() => {
      void _continueRun(repo, { retry: true });
    }, DISK_RECHECK_INTERVAL_S * 1000);
    pendingTimers.set(repo, timer);
  }

  /**
   * The disk gate of a spawn, shared by startRun and _continueRun: true when a low or unreadable
   * disk held the spawn. With minFreeDiskGb 0 it passes without reading reaper.agentRunsDir.
   */
  function _heldForDisk(repo: string, state: ContinuousRunState): boolean {
    const minFreeDiskGb = getConfig().minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB;
    if (minFreeDiskGb <= 0) return false;
    const check = checkDiskSpace({
      dir: getConfig().reaper.agentRunsDir,
      minFreeDiskGb,
      statfs,
      log,
    });
    if (check.ok) return false;
    _holdForDisk(repo, state, check);
    return true;
  }

  async function _continueRun(repo: string, opts: { retry?: boolean; afterBlocked?: boolean } = {}): Promise<void> {
    pendingTimers.delete(repo);

    const state = runs.get(repo);
    if (state === undefined) return;

    // Re-check at entry
    if (state.status !== 'running' || state.stopRequested || shuttingDown) {
      _stopRun(repo, 'operator_request');
      return;
    }

    state.phase = 'fetching';

    // Store the in-flight continuation promise for shutdown to await
    // (we reassign below, so we need a forward reference pattern)
    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightContinuations.set(repo, inFlightPromise);

    try {
      // Find the repo config for this run (current config, so hot reloads apply)
      const repoConfig = getConfig().repos.find((r) => `${r.owner}/${r.name}` === repo);
      if (repoConfig === undefined) {
        log.error('Continuous runner: repo config not found', { repo });
        _stopRun(repo, 'item_failed');
        return;
      }

      const owner = repoConfig.owner;
      const name = repoConfig.name;
      const roadmapPath = repoConfig.roadmapPath ?? 'ROADMAP.md';
      const baseBranch = repoConfig.baseBranch ?? 'development';

      // Fetch the ROADMAP from GitHub
      let roadmapContent: string;
      try {
        roadmapContent = await github.getFileContents(owner, name, roadmapPath, baseBranch);
      } catch (err: unknown) {
        const isRateLimitOrServer =
          err instanceof GitHubApiError && (err.status === 429 || err.status >= 500);
        const stopReason: ContinuousRunStopReason = isRateLimitOrServer
          ? 'roadmap_fetch_failed'
          : 'item_failed';
        log.error('Continuous runner: failed to fetch ROADMAP', {
          repo,
          error: err instanceof Error ? err.message : String(err),
        });
        _stopRun(repo, stopReason);
        return;
      }

      // Re-check after await
      if (state.stopRequested || shuttingDown) {
        _stopRun(repo, 'operator_request');
        return;
      }

      // Parse ROADMAP and count unchecked items
      const tasks = parseRoadmap(roadmapContent);
      const uncheckedCount = tasks.filter((t) => !t.checked).length;

      // No-progress check: if unchecked count hasn't decreased, the session
      // didn't tick its ROADMAP item. Retries skip it: the timed-out session never
      // got to tick its item, so the count is expected to be unchanged. A blocked
      // end skips it too: the session reported its item unfinishable, not unticked.
      if (opts.retry !== true && opts.afterBlocked !== true && uncheckedCount >= state.unchecked_count_at_spawn) {
        log.warn('Continuous runner: no progress detected (ROADMAP item not ticked)', {
          repo,
          unchecked_count_at_spawn: state.unchecked_count_at_spawn,
          unchecked_count_now: uncheckedCount,
        });
        _stopRun(repo, 'no_progress');
        return;
      }

      _logUnnamedTasks(repo, tasks);
      const holds = deriveHolds(sessionFiles.listSessions(), repo);
      if (holds.runHeld) {
        _stopRun(repo, 'run_held');
        return;
      }
      const nextTask = pickFirstOpenItem(tasks, holds.items);
      const held = [...holds.items].sort();

      if (nextTask === null) {
        // Every open item is held, or the queue is empty
        _stopRun(repo, _unpickedStopReason(tasks));
        return;
      }

      // Re-check before spawn
      if (state.stopRequested || shuttingDown) {
        _stopRun(repo, 'operator_request');
        return;
      }

      // Collision check (NFR-3)
      if (sessionMgr.hasActiveSessionForRepo(repo)) {
        log.warn('Continuous runner: collision — active session found, stopping chain', { repo });
        _stopRun(repo, 'item_failed');
        return;
      }

      // Disk gate: no spawn while the agent-runs disk is low or its free space cannot be read.
      if (_heldForDisk(repo, state)) return;
      const resumedFromHold = state.disk_low_seen;
      state.disk_low_seen = false;

      // Pacing gate: hold the spawn while the Claude usage windows are nearly used
      if (_pacingBlocked(repo)) {
        _holdForPacing(repo, state);
        return;
      }

      state.phase = 'spawning';
      state.unchecked_count_at_spawn = uncheckedCount;

      // Read the prompt file fresh for this cron entry
      let promptContent: string;
      try {
        promptContent = fs.readFileSync(state.promptFile, 'utf-8');
      } catch (err: unknown) {
        log.error('Continuous runner: failed to read prompt file', {
          repo,
          promptFile: state.promptFile,
          error: err instanceof Error ? err.message : String(err),
        });
        _stopRun(repo, 'item_failed');
        return;
      }

      // Spawn the next session. A backoff retry logs `retry`; otherwise the run's origin.
      const spawnTrigger: RunTrigger = opts.retry === true ? 'retry' : state.trigger;
      try {
        const handle = await sessionMgr.createSession(
          composeCronPrompt(promptContent, repo, { id: nextTask.item, held }),
          repo,
          undefined,
          nextTask.item,
        );
        state.phase = 'session_active';
        state.current_session_id = handle.sessionId;
        log.info('Continuous runner: next session started', {
          repo,
          continuous_run_repo: repo,
          items_completed_before_this_item: state.items_completed,
          next_task: nextTask.text,
          item: nextTask.item,
          session_id: handle.sessionId,
          trigger: spawnTrigger,
          ...(resumedFromHold ? { resumed_from_disk_hold: true } : {}),
        });
      } catch (err: unknown) {
        log.error('Continuous runner: failed to create next session', {
          repo,
          error: err instanceof Error ? err.message : String(err),
        });
        _stopRun(repo, 'item_failed');
      }
    } finally {
      inFlightContinuations.delete(repo);
      resolveInFlight();
    }
  }

  // ---------------------------------------------------------------------------
  // Public interface
  // ---------------------------------------------------------------------------

  const runner: ContinuousRunner = {
    async startRun(cronEntry: CronConfig, repoConfig: RepoConfig, trigger: RunOrigin): Promise<void> {
      const repo = `${repoConfig.owner}/${repoConfig.name}`;
      const existingRun = runs.get(repo);

      // Collision guard: prevent double-start on same repo
      if (existingRun !== undefined && existingRun.status === 'running') {
        log.warn('Continuous runner: run already active for repo, skipping', {
          repo,
          cronName: cronEntry.name,
        });
        return;
      }

      // Read the prompt file
      let promptContent: string;
      try {
        promptContent = fs.readFileSync(cronEntry.promptFile, 'utf-8');
      } catch (err: unknown) {
        log.error('Continuous runner: failed to read prompt file in startRun', {
          repo,
          promptFile: cronEntry.promptFile,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      // Fetch ROADMAP to get initial unchecked count for no-progress detection
      const owner = repoConfig.owner;
      const name = repoConfig.name;
      const roadmapPath = repoConfig.roadmapPath ?? 'ROADMAP.md';
      const baseBranch = repoConfig.baseBranch ?? 'development';

      // A failed fetch throws before any run state or session exists, so nothing is recorded.
      let roadmapContent: string;
      try {
        roadmapContent = await github.getFileContents(owner, name, roadmapPath, baseBranch);
      } catch (err: unknown) {
        log.error('Continuous runner: failed to fetch ROADMAP in startRun', {
          repo,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      const tasks = parseRoadmap(roadmapContent);
      const initialUncheckedCount = tasks.filter((t) => !t.checked).length;
      _logUnnamedTasks(repo, tasks);
      const holds = deriveHolds(sessionFiles.listSessions(), repo);
      const nextTask = holds.runHeld ? null : pickFirstOpenItem(tasks, holds.items);
      const held = [...holds.items].sort();

      const state: ContinuousRunState = {
        repo,
        cronName: cronEntry.name,
        promptFile: cronEntry.promptFile,
        status: 'running',
        phase: 'spawning',
        trigger,
        stopRequested: false,
        items_completed: 0,
        consecutive_failures: 0,
        current_session_id: null,
        unchecked_count_at_spawn: initialUncheckedCount,
        disk_low_seen: false,
        started_at: Math.floor(Date.now() / 1000),
      };
      runs.set(repo, state);

      if (holds.runHeld) {
        _stopRun(repo, 'run_held');
        return;
      }
      if (nextTask === null) {
        // Every open item is held, absent or checked: record the run stopped, spawn nothing.
        _stopRun(repo, _unpickedStopReason(tasks));
        return;
      }

      // Disk gate, as in _continueRun: a low disk holds the first spawn; the run stays running
      // and its re-check resumes through _continueRun.
      if (_heldForDisk(repo, state)) return;

      // Pacing gate: hold the first spawn while the Claude usage windows are nearly used
      if (_pacingBlocked(repo)) {
        _holdForPacing(repo, state);
        return;
      }

      // Spawn the first session
      try {
        const handle = await sessionMgr.createSession(
          composeCronPrompt(promptContent, repo, { id: nextTask.item, held }),
          repo,
          undefined,
          nextTask.item,
        );
        state.current_session_id = handle.sessionId;
        state.phase = 'session_active';
        log.info('Continuous run started', {
          repo,
          continuous_run_repo: repo,
          items_completed_before_this_item: 0,
          cronName: cronEntry.name,
          session_id: handle.sessionId,
          trigger,
        });
      } catch (err: unknown) {
        log.error('Continuous runner: failed to create initial session', {
          repo,
          error: err instanceof Error ? err.message : String(err),
        });
        _stopRun(repo, 'item_failed');
        throw err;
      }
    },

    notifySessionEnded(sessionId: string, repo: string | undefined, reason: string): void {
      if (repo === undefined) return;
      const state = runs.get(repo);
      if (state === undefined || state.status !== 'running') return;

      // Only handle notifications for the current session of this run
      if (state.current_session_id !== sessionId) return;

      state.current_session_id = null;

      if (reason === 'merged') {
        state.items_completed++;
        state.consecutive_failures = 0;

        // Check stop conditions before scheduling continuation
        if (state.stopRequested || shuttingDown) {
          _stopRun(repo, 'operator_request');
          return;
        }

        // Continuation via setTimeout(0) — ensures session is fully gone from registry first
        _scheduleContinuation(repo, state, 0, false);
        return;
      }

      // Blocked end: the session reported that it cannot finish its item (design C14). A repeat of
      // an item that was released by unhold and blocked again stops the run; the end is not counted.
      if (reason === BLOCKED_STATUS) {
        const item = _blockedItemOf(repo, sessionId);
        if (item !== undefined && isRepeatBlocked(sessionFiles.listSessions(), repo, item)) {
          _stopRun(repo, 'repeat_blocked');
          return;
        }

        state.consecutive_failures++;
        if (state.consecutive_failures >= REPEATED_FAILURE_LIMIT) {
          _stopRun(repo, 'repeated_failure');
          notify?.(repo, 'repeated_failure', sessionId);
          return;
        }

        if (state.stopRequested || shuttingDown) {
          _stopRun(repo, 'operator_request');
          return;
        }

        // The held item is skipped by the next pick, so the continuation runs at once
        _scheduleContinuation(repo, state, 0, false, true);
        return;
      }

      // Non-merged, non-timeout termination — stop the chain
      if (!isRetryableTermination(reason)) {
        _stopRun(repo, 'item_failed');
        return;
      }

      // Timed-out session: retry on the same item after backoff, unless it is the
      // REPEATED_FAILURE_LIMIT-th consecutive failure
      state.consecutive_failures++;
      if (state.consecutive_failures >= REPEATED_FAILURE_LIMIT) {
        _stopRun(repo, 'repeated_failure');
        notify?.(repo, 'repeated_failure', sessionId);
        return;
      }

      if (state.stopRequested || shuttingDown) {
        _stopRun(repo, 'operator_request');
        return;
      }

      const delayMs = retryDelayMs(state.consecutive_failures, retryBackoffMs);
      log.warn('Continuous runner: retry scheduled', {
        repo,
        session_id: sessionId,
        termination_reason: reason,
        consecutive_failures: state.consecutive_failures,
        delay_minutes: delayMs / 60_000,
      });
      _scheduleContinuation(repo, state, delayMs, true);
    },

    requestStop(repo: string): void {
      const state = runs.get(repo);
      if (state === undefined) {
        throw new Error(`No continuous run found for repo: ${repo}`);
      }
      if (state.status !== 'running') {
        throw new Error(`Continuous run for ${repo} is already stopped (reason: ${state.stop_reason ?? 'unknown'})`);
      }

      state.stopRequested = true;
      log.info('Continuous runner: stop requested', { repo });

      // Phase-aware immediate stop: if pending or held by the pacing or disk gate, clear the timer and stop now
      if (state.phase === 'pending' || state.phase === 'held_pacing' || state.phase === 'disk_low') {
        const timer = pendingTimers.get(repo);
        if (timer !== undefined) {
          clearTimeout(timer);
          pendingTimers.delete(repo);
        }
        _stopRun(repo, 'operator_request');
      }
      // For session_active, fetching, spawning: the flag is set; the next check will stop
    },

    getRunState(repo: string): ContinuousRunState | null {
      return runs.get(repo) ?? null;
    },

    listRuns(): ContinuousRunDTO[] {
      return [...runs.values()].map((state) => {
        const dto: ContinuousRunDTO = {
          repo: state.repo,
          status: state.status,
          trigger: state.trigger,
          items_completed: state.items_completed,
          current_session_id: state.current_session_id,
          started_at: state.started_at,
        };
        if (state.stop_reason !== undefined) {
          dto.stop_reason = state.stop_reason;
        }
        if (state.stopped_at !== undefined) {
          dto.stopped_at = state.stopped_at;
        }
        // `_stopRun` leaves phase as it was, so a run stopped while held must not report held_pacing
        if (state.status === 'running' && state.phase === 'held_pacing') {
          dto.phase = 'held_pacing';
        }
        if (state.status === 'running' && state.phase === 'disk_low') {
          dto.phase = 'disk_low';
        }
        return dto;
      });
    },

    beginShutdown(): void {
      shuttingDown = true;

      // Clear all pending timers
      for (const [, timer] of pendingTimers) {
        clearTimeout(timer);
      }
      pendingTimers.clear();
    },

    async shutdown(): Promise<void> {
      runner.beginShutdown();

      // Await all in-flight continuations to prevent createSession after sessionMgr.shutdown()
      await Promise.all([...inFlightContinuations.values()]);
    },
  };

  return runner;
}
