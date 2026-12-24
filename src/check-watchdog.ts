import type {
  GitHubClient,
  CiProbeClient,
  CheckRunSummary,
  ProbeResult,
  CombinedStatusSummary,
} from './github.js';
import type { SessionManager } from './session-mgr.js';
import type { SessionMeta } from './session-files.js';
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
// CI-start nudge (papercuts W2 C8)
// ---------------------------------------------------------------------------

/** How long check-runs and the combined status must both stay empty before the CI-start nudge. */
export const CI_START_NUDGE_DELAY_MS = 900_000;
/** Leading characters of the head SHA written in the CI-start nudge. */
export const CI_START_NUDGE_SHA_LENGTH = 7;

/** One poll's answers for a head SHA. `combinedStatus` and `statusCount` are null when the combined status was not fetched. */
export interface CiStartObservation {
  checkRunsStatus: number;
  checkRunCount: number;
  combinedStatus: number | null;
  statusCount: number | null;
}

/**
 * Advance the empty-duration count for one head SHA. An observation is empty when check-runs
 * is 200 with no runs and the combined status is 200 with no statuses. Any other observation
 * restarts the count. The nudge is due when the count has run for `CI_START_NUDGE_DELAY_MS`
 * and the SHA was not nudged yet.
 */
export function evaluateCiStartNudge(input: {
  observation: CiStartObservation;
  firstEmptyAt: number | undefined;
  nudged: boolean;
  now: number;
}): { due: boolean; firstEmptyAt: number | undefined } {
  const o = input.observation;
  const empty = o.checkRunsStatus === 200 && o.checkRunCount === 0 && o.combinedStatus === 200 && o.statusCount === 0;
  if (!empty) return { due: false, firstEmptyAt: undefined };
  const firstEmptyAt = input.firstEmptyAt ?? input.now;
  const due = !input.nudged && input.now - firstEmptyAt >= CI_START_NUDGE_DELAY_MS;
  return { due, firstEmptyAt };
}

/** The CI-start nudge text; `headSha` is cut to `CI_START_NUDGE_SHA_LENGTH` characters. */
export function ciStartNudgePrompt(headSha: string): string {
  return `CI did not start on ${headSha.slice(0, CI_START_NUDGE_SHA_LENGTH)}. Call report_outcome with outcome blocked.`;
}

// ---------------------------------------------------------------------------
// CheckWatchdog — interval-based poller
// ---------------------------------------------------------------------------

/** Repos whose CI signal the watchdog cannot read through check-runs (C6, C7). */
export interface CiHealth {
  degraded_repos: string[];
  blind_repos: string[];
}

export interface CheckWatchdog {
  poll(): Promise<void>;
  start(intervalMs: number): void;
  stop(): void;
  getCiHealth(): CiHealth;
}

/** The session fields the watchdog reads. */
export type WatchdogSession = Pick<SessionMeta, 'session_id' | 'status' | 'prs'>;

/** The raw probe answers for one head SHA; the fallbacks are null when check-runs did not need them. */
interface CiProbes {
  checkRuns: ProbeResult<CheckRunSummary[]>;
  actions: ProbeResult<CheckRunSummary[]> | null;
  combined: ProbeResult<CombinedStatusSummary> | null;
}

export function createCheckWatchdog(deps: {
  github: Pick<GitHubClient, 'getPullState'> & CiProbeClient;
  sessionMgr: Pick<SessionManager, 'injectPrompt'> & { getActiveSession(sessionId: string): unknown };
  sessionFiles: { listSessions(): WatchdogSession[] };
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Clock for the log rate limit; defaults to `Date.now`. */
  now?: () => number;
}): CheckWatchdog {
  const { github, sessionMgr, sessionFiles, log } = deps;
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;

  // In-memory set of already-delivered nudge keys
  const nudgedChecks = new Set<string>();

  // CI-start nudge (C8), keyed `<repo>@<headSha>`: when the empty-duration count started, and
  // the SHAs already nudged. shortcut: both maps are in memory, so a restart restarts the count.
  const ciStartEmptySince = new Map<string, number>();
  const ciStartNudged = new Set<string>();

  // Per repo, while its latest check-runs answer was 403 or 404. `blind` is set when the
  // fallback signal was unknown too. A repo leaves the map on 200 or when a poll stops seeing it.
  const ciRepoState = new Map<string, { blind: boolean }>();
  // Last time each rate-limited CI-signal log line was written: by repo, or by repo and source.
  const degradedLoggedAt = new Map<string, number>();
  const unknownLoggedAt = new Map<string, number>();

  function warnRateLimited(
    lastLoggedAt: Map<string, number>,
    key: string,
    msg: string,
    fields: Record<string, unknown>,
  ): void {
    const nowMs = now();
    if (!shouldLogDegraded(lastLoggedAt.get(key), nowMs)) return;
    lastLoggedAt.set(key, nowMs);
    log.warn(msg, fields);
  }

  /**
   * Check-runs first. The actions and combined-status fallbacks run only when check-runs is 403
   * or 404. The combined status also runs when check-runs is 200 with no runs, for the CI-start nudge.
   */
  async function probeCi(owner: string, repo: string, sha: string): Promise<CiProbes> {
    const checkRuns = await github.probeCheckRuns(owner, repo, sha);
    const fallback = checkRuns.status === 403 || checkRuns.status === 404;
    const emptyCheckRuns = checkRuns.status === 200 && checkRuns.data?.length === 0;
    if (!fallback && !emptyCheckRuns) {
      return { checkRuns, actions: null, combined: null };
    }
    const [actions, combined] = await Promise.all([
      fallback ? github.probeActionsRuns(owner, repo, sha) : Promise.resolve(null),
      github.probeCombinedStatus(owner, repo, sha),
    ]);
    return { checkRuns, actions, combined };
  }

  /**
   * CI-start nudge (C8). Advance the empty-duration count for one head SHA and inject the nudge
   * once it is due. A failed injection keeps the count, so the next poll retries.
   */
  async function trackCiStart(sessionId: string, repoFull: string, headSha: string, probes: CiProbes): Promise<void> {
    const key = `${repoFull}@${headSha}`;
    const combined = probes.combined;
    if (probes.checkRuns.status === 200 && combined !== null && combined.status !== 200) {
      warnRateLimited(unknownLoggedAt, `${repoFull}|combined_status`, 'ci_signal_unknown', {
        repo: repoFull,
        source: 'combined_status',
        status: combined.status,
      });
    }

    const observation: CiStartObservation = {
      checkRunsStatus: probes.checkRuns.status,
      checkRunCount: probes.checkRuns.data?.length ?? 0,
      combinedStatus: combined?.status ?? null,
      statusCount: combined?.data?.statuses.length ?? null,
    };
    const nudged = ciStartNudged.has(key);
    const result = evaluateCiStartNudge({
      observation,
      firstEmptyAt: ciStartEmptySince.get(key),
      nudged,
      now: now(),
    });
    if (result.firstEmptyAt === undefined || nudged) {
      ciStartEmptySince.delete(key);
    } else {
      ciStartEmptySince.set(key, result.firstEmptyAt);
    }
    if (!result.due) return;

    await sessionMgr.injectPrompt(sessionId, ciStartNudgePrompt(headSha), 'router');
    ciStartNudged.add(key);
    ciStartEmptySince.delete(key);
    log.info('Check watchdog: CI-start nudge delivered', { sessionId, repo: repoFull, headSha });
  }

  /** Record a repo's CI membership and write its rate-limited CI-signal log lines. */
  function recordCiSignal(repoFull: string, probes: CiProbes, signal: CiSignal): void {
    const checkStatus = probes.checkRuns.status;
    if (checkStatus === 200) {
      ciRepoState.delete(repoFull);
    } else if (checkStatus === 403 || checkStatus === 404) {
      ciRepoState.set(repoFull, { blind: signal.blind });
    }
    // Any other check-runs status leaves the repo's membership unchanged.

    if (checkStatus !== 200 && checkStatus !== 403 && checkStatus !== 404) {
      warnRateLimited(unknownLoggedAt, `${repoFull}|check_runs`, 'ci_signal_unknown', {
        repo: repoFull,
        source: 'check_runs',
        status: checkStatus,
      });
    }
    if (signal.degraded) {
      warnRateLimited(degradedLoggedAt, repoFull, 'ci_signal_degraded', {
        repo: repoFull,
        check_runs_status: checkStatus,
        blind: signal.blind,
      });
    }
    for (const source of signal.unknownSources) {
      const status = source === 'actions_runs' ? probes.actions?.status : probes.combined?.status;
      warnRateLimited(unknownLoggedAt, `${repoFull}|${source}`, 'ci_signal_unknown', {
        repo: repoFull,
        source,
        status,
      });
    }
  }

  async function poll(): Promise<void> {
    // Iterate over all sessions that have open registered PRs
    const allSessions = sessionFiles.listSessions();
    const activeSessions = allSessions.filter((m) => m.status === 'active');
    // Repos this poll reached through an open registered PR; the others leave the CI health lists.
    const polledRepos = new Set<string>();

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
          polledRepos.add(pr.repo);

          const probes = await probeCi(owner, repo, pullState.headSha);
          const signal = resolveCiSignal(probes.checkRuns, probes.actions, probes.combined);
          recordCiSignal(pr.repo, probes, signal);
          await trackCiStart(sessionId, pr.repo, pullState.headSha, probes);

          const checkRuns = signal.runs;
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

    for (const repoFull of [...ciRepoState.keys()]) {
      if (!polledRepos.has(repoFull)) ciRepoState.delete(repoFull);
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

    getCiHealth(): CiHealth {
      const degraded: string[] = [];
      const blind: string[] = [];
      for (const [repoFull, state] of ciRepoState) {
        degraded.push(repoFull);
        if (state.blind) blind.push(repoFull);
      }
      return { degraded_repos: degraded.sort(), blind_repos: blind.sort() };
    },
  };

  return watchdog;
}
