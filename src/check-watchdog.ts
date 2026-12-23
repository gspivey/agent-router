import type { GitHubClient, CheckRunSummary, ProbeResult, CombinedStatusSummary } from './github.js';
import type { SessionManager } from './session-mgr.js';
import type { SessionFiles } from './session-files.js';
import type { Logger } from './log.js';

// ---------------------------------------------------------------------------
// Pure functions (exported for Tier 1 testing)
// ---------------------------------------------------------------------------

/** Build idempotency key for a nudge: prevents re-nudging the same outcome. */
export function nudgeKey(pr: number, headSha: string, conclusion: string): string {
  return `${pr}:${headSha}:${conclusion}`;
}

/** True when every check run in the array has status 'completed'. */
export function allTerminal(checkRuns: CheckRunSummary[]): boolean {
  if (checkRuns.length === 0) return false;
  return checkRuns.every((cr) => cr.status === 'completed');
}

/** Summarize the overall conclusion from a set of terminal check runs. */
export function summarizeConclusion(checkRuns: CheckRunSummary[]): string {
  const failed = checkRuns.filter((cr) => cr.conclusion !== 'success' && cr.conclusion !== 'skipped');
  if (failed.length === 0) return 'success';
  return 'failure';
}

/** Minimum gap between two degraded/unknown CI-signal log lines for the same repo (and source). */
export const CI_DEGRADED_LOG_INTERVAL_MS = 3_600_000;

export interface CiSignal {
  runs: CheckRunSummary[];
  degraded: boolean;
  blind: boolean;
  /** Fallback sources whose status made the signal unknown (empty unless `blind`). */
  unknownSources: Array<'actions_runs' | 'combined_status'>;
}

/**
 * Decide the CI signal for one ref from the check-runs probe and its fallbacks.
 *
 * A fallback source *answered* when the actions runs status is 200 or 404 (Actions not
 * enabled adds no runs), or the combined status is 200. When check-runs is 403 or 404 and
 * either source did not answer, the signal is unknown: `runs` is empty, `blind` is true and
 * the failing sources are listed. Nothing is taken from the source that did answer, so one
 * source alone is never taken as the CI result. `null` means the fallback was not fetched.
 */
export function resolveCiSignal(
  checkRuns: ProbeResult<CheckRunSummary[]>,
  actions: ProbeResult<CheckRunSummary[]> | null,
  combined: ProbeResult<CombinedStatusSummary> | null,
): CiSignal {
  if (checkRuns.status === 200) {
    return { runs: checkRuns.data ?? [], degraded: false, blind: false, unknownSources: [] };
  }
  if (checkRuns.status !== 403 && checkRuns.status !== 404) {
    return { runs: [], degraded: false, blind: false, unknownSources: [] };
  }

  const unknownSources: CiSignal['unknownSources'] = [];
  const actionsAnswered = actions !== null && (actions.status === 200 || actions.status === 404);
  const combinedAnswered = combined !== null && combined.status === 200;
  if (!actionsAnswered) unknownSources.push('actions_runs');
  if (!combinedAnswered) unknownSources.push('combined_status');
  if (unknownSources.length > 0) {
    return { runs: [], degraded: true, blind: true, unknownSources };
  }

  const runs: CheckRunSummary[] = [];
  if (actions !== null && actions.status === 200 && actions.data !== null) {
    runs.push(...actions.data);
  }
  if (combined !== null && combined.data !== null) {
    for (const s of combined.data.statuses) {
      if (s.state === 'pending') {
        runs.push({ id: 0, name: s.context, status: 'in_progress', conclusion: null });
      } else if (s.state === 'success') {
        runs.push({ id: 0, name: s.context, status: 'completed', conclusion: 'success' });
      } else {
        runs.push({ id: 0, name: s.context, status: 'completed', conclusion: 'failure' });
      }
    }
  }
  return { runs, degraded: true, blind: false, unknownSources: [] };
}

/** True when a degraded/unknown CI-signal log is due: never logged, or the interval has elapsed. */
export function shouldLogDegraded(lastLoggedAtMs: number | undefined, nowMs: number): boolean {
  return lastLoggedAtMs === undefined || nowMs - lastLoggedAtMs >= CI_DEGRADED_LOG_INTERVAL_MS;
}

// ---------------------------------------------------------------------------
// CheckWatchdog — interval-based poller
// ---------------------------------------------------------------------------

export interface CheckWatchdog {
  poll(): Promise<void>;
  start(intervalMs: number): void;
  stop(): void;
}

export function createCheckWatchdog(deps: {
  github: GitHubClient;
  sessionMgr: SessionManager;
  sessionFiles: SessionFiles;
  log: Logger;
}): CheckWatchdog {
  const { github, sessionMgr, sessionFiles, log } = deps;
  let timer: ReturnType<typeof setInterval> | null = null;

  // In-memory set of already-delivered nudge keys
  const nudgedChecks = new Set<string>();

  async function poll(): Promise<void> {
    // Iterate over all sessions that have open registered PRs
    const allSessions = sessionFiles.listSessions();
    const activeSessions = allSessions.filter((m) => m.status === 'active');

    for (const meta of activeSessions) {
      if (meta.prs.length === 0) continue;

      const sessionId = meta.session_id;
      const handle = sessionMgr.getActiveSession(sessionId);
      if (handle === null) continue;

      for (const pr of meta.prs) {
        if (pr.merged_at !== undefined) continue; // already merged

        const slash = pr.repo.indexOf('/');
        if (slash < 1 || slash === pr.repo.length - 1) continue;
        const owner = pr.repo.slice(0, slash);
        const repo = pr.repo.slice(slash + 1);

        try {
          const pullState = await github.getPullState(owner, repo, pr.pr_number);
          if (pullState.state !== 'open') continue;
          if (pullState.headSha === null) continue;

          const checkRuns = await github.getCheckRunsForRef(owner, repo, pullState.headSha);
          if (!allTerminal(checkRuns)) continue;

          const conclusion = summarizeConclusion(checkRuns);
          const key = nudgeKey(pr.pr_number, pullState.headSha, conclusion);

          if (nudgedChecks.has(key)) continue;

          // Compose the wake prompt
          const prompt = conclusion === 'success'
            ? `CI checks are green on PR #${pr.pr_number} (head: ${pullState.headSha.slice(0, 7)}). All ${checkRuns.length} check(s) passed. Proceed with the next step.`
            : `CI checks completed on PR #${pr.pr_number} (head: ${pullState.headSha.slice(0, 7)}) with failures. Read the posted check report and fix the issues.`;

          await sessionMgr.injectPrompt(sessionId, prompt, 'router');
          nudgedChecks.add(key);

          log.info('Check watchdog: nudge delivered', {
            sessionId,
            repo: pr.repo,
            pr_number: pr.pr_number,
            headSha: pullState.headSha,
            conclusion,
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('Check watchdog: GitHub error, will retry next interval', {
            sessionId,
            repo: pr.repo,
            pr_number: pr.pr_number,
            error: msg,
          });
          // Best-effort: log and continue, never crash
        }
      }
    }
  }

  const watchdog: CheckWatchdog = {
    poll,

    start(intervalMs: number): void {
      if (timer !== null) return;
      timer = setInterval(() => {
        poll().catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('Check watchdog poll error', { error: msg });
        });
      }, intervalMs);
    },

    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };

  return watchdog;
}
