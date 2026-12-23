import { Hono } from 'hono';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionManager } from './session-mgr.js';
import type { SessionFiles, SessionMeta } from './session-files.js';
import type { SSEBroker } from './sse-broker.js';
import type { Logger } from './log.js';
import type { AuthResult } from './web-auth.js';
import type { AgentRouterConfig, RepoConfig, CronConfig } from './config.js';
import type { TokenStore } from './token-store.js';
import { getTokenHealthSummary } from './token-store.js';
import type { Database, CronState } from './db.js';
import { getCronScheduleState } from './cron-state.js';
import { getNextCronFire } from './cron-next.js';
import { deriveWaitingFor } from './ui/logic.js';
import { computeProjectHealth, computeTokenCoverage, partitionRepos } from './projects.js';
import type { ProjectConfig, RepoSessionCounts } from './projects.js';
import type { RestartRequiredCondition } from './restart-required.js';
import type { ContinuousRunDTO } from './continuous-runner.js';

type WebEnv = { Variables: { auth: AuthResult } };

function errorEnvelope(code: string, message: string, details?: unknown): { error: { code: string; message: string; details?: unknown } } {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

// --- Pure helpers (exported for testing) ---

const VALID_STATUSES = new Set(['active', 'completed', 'abandoned', 'failed', 'blocked']);

export function validateStatus(value: string): value is SessionMeta['status'] {
  return VALID_STATUSES.has(value);
}

export function validateSince(value: string): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

export function validateLimit(value: string): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 500) return null;
  return n;
}

export function validateLines(value: string): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2000) return null;
  return n;
}

export function validateOffset(value: string): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

export function validateRepo(value: string): boolean {
  return value.includes('/');
}

export function validatePrompt(body: unknown): { valid: true; prompt: string } | { valid: false; reason: string } {
  if (body === null || typeof body !== 'object') {
    return { valid: false, reason: 'Request body must be a JSON object' };
  }
  const obj = body as Record<string, unknown>;
  if (!('prompt' in obj) || typeof obj['prompt'] !== 'string') {
    return { valid: false, reason: 'Missing or invalid "prompt" field' };
  }
  const trimmed = obj['prompt'].trim();
  if (trimmed.length === 0) {
    return { valid: false, reason: 'Prompt must not be empty or whitespace-only' };
  }
  if (trimmed.length > 10000) {
    return { valid: false, reason: 'Prompt exceeds maximum length of 10000 characters' };
  }
  return { valid: true, prompt: trimmed };
}

export interface SessionSummary {
  session_id: string;
  repo: string | null;
  status: SessionMeta['status'];
  created_at: number;
  completed_at: number | null;
  termination_reason: string | null;
  prs: Array<{ repo: string; pr_number: number; registered_at: number }>;
  waiting_for: string | null;
}

export function metaToSummary(meta: SessionMeta, waitingFor?: string): SessionSummary {
  return {
    session_id: meta.session_id,
    repo: meta.repo ?? null,
    status: meta.status,
    created_at: meta.created_at,
    completed_at: meta.completed_at,
    termination_reason: meta.termination_reason ?? null,
    prs: meta.prs,
    waiting_for: waitingFor ?? null,
  };
}

export function filterSessions(
  sessions: SessionMeta[],
  status: SessionMeta['status'] | undefined,
  since: number | undefined,
  limit: number,
): SessionSummary[] {
  let filtered = sessions;
  if (status !== undefined) {
    filtered = filtered.filter(s => s.status === status);
  }
  if (since !== undefined) {
    filtered = filtered.filter(s => s.created_at >= since);
  }
  return filtered.slice(0, limit).map(m => metaToSummary(m));
}

/**
 * Read the type field of the last NDJSON entry in a stream.log file.
 * Returns undefined if the file is empty or unreadable.
 */
export function getLastStreamEntryType(streamPath: string): string | undefined {
  let content: string;
  try {
    content = fs.readFileSync(streamPath, 'utf-8');
  } catch {
    return undefined;
  }
  if (content.length === 0) return undefined;
  // Find the last non-empty line
  const lines = content.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line && line.length > 0) {
      try {
        const entry = JSON.parse(line) as { type?: string };
        return entry.type;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export interface PaginatedResult {
  sessions: SessionSummary[];
  total: number;
  offset: number;
  limit: number;
}

/**
 * Paginate sessions with the rule that active sessions are always included.
 * Active sessions appear first, then non-active sessions fill the remaining slots.
 * The offset/limit apply to the non-active portion only; all active sessions are
 * always returned regardless of offset.
 */
export function paginateSessions(
  sessions: SessionMeta[],
  status: SessionMeta['status'] | undefined,
  since: number | undefined,
  limit: number,
  offset: number,
  waitingForFn: (meta: SessionMeta) => string | undefined,
): PaginatedResult {
  let filtered = sessions;
  if (status !== undefined) {
    filtered = filtered.filter(s => s.status === status);
  }
  if (since !== undefined) {
    filtered = filtered.filter(s => s.created_at >= since);
  }

  const total = filtered.length;

  // If a specific status is requested, simple slice pagination
  if (status !== undefined) {
    const page = filtered.slice(offset, offset + limit);
    return {
      sessions: page.map(m => metaToSummary(m, waitingForFn(m))),
      total,
      offset,
      limit,
    };
  }

  // Split into active (always shown) and non-active (paginated)
  const active = filtered.filter(s => s.status === 'active');
  const nonActive = filtered.filter(s => s.status !== 'active');

  const nonActivePage = nonActive.slice(offset, offset + limit);
  const combined = [...active, ...nonActivePage];

  return {
    sessions: combined.map(m => metaToSummary(m, waitingForFn(m))),
    total,
    offset,
    limit,
  };
}

/**
 * Read the last `lines` NDJSON entries from a stream.log file.
 *
 * Returns the parsed valid entries, the count of malformed lines within the
 * returned window (`skipped_lines`), and `first_event_id`/`last_event_id` —
 * the SSE broker ids of the FIRST and LAST valid entries in the slice.
 *
 * Broker id derivation (HIGH-B — verified against src/sse-broker.ts):
 * The SSE broker assigns `id = raw 1-indexed line number` to EVERY line it
 * emits, including malformed ones — it does NOT drop malformed lines before id
 * assignment, so broker ids are NOT contiguous across *valid* entries when a
 * malformed line sits between them. (This contradicts the earlier spec
 * assumption that malformed lines are dropped before id assignment; per the
 * HIGH-B gate the derivation is redesigned to match the real broker, which is
 * the source of truth.) Therefore `first_event_id`/`last_event_id` are the raw
 * 1-indexed line numbers of the first/last valid entries, which equal the SSE
 * ids the broker will emit for those entries. The SPA sends
 * `Last-Event-ID: <last_event_id>` so SSE replay resumes exactly after the
 * last entry in this slice.
 *
 * `skipped_lines` (malformed lines within the window) is informational only and
 * is NOT used to derive ids. In particular `last_event_id` is NOT
 * `skipped_lines + entries.length`.
 *
 * Both ids are `null` when there are no valid entries in the slice.
 */
export function tailStreamLog(
  streamPath: string,
  lines: number,
): { entries: unknown[]; skipped_lines: number; first_event_id: number | null; last_event_id: number | null } {
  let content: string;
  try {
    content = fs.readFileSync(streamPath, 'utf-8');
  } catch {
    return { entries: [], skipped_lines: 0, first_event_id: null, last_event_id: null };
  }

  if (content.length === 0) {
    return { entries: [], skipped_lines: 0, first_event_id: null, last_event_id: null };
  }

  // Non-empty lines, mirroring the broker's line accounting for append-only
  // NDJSON (one entry per line, no interior blank lines). The broker numbers
  // lines from 1, so the raw line number of rawLines[i] is i + 1.
  const rawLines = content.split('\n').filter(l => l.length > 0);
  const windowStart = Math.max(0, rawLines.length - lines);
  const tail = rawLines.slice(windowStart);

  const entries: unknown[] = [];
  let skipped = 0;
  let firstEventId: number | null = null;
  let lastEventId: number | null = null;

  for (let i = 0; i < tail.length; i++) {
    const line = tail[i]!;
    try {
      entries.push(JSON.parse(line));
      // Raw 1-indexed line number == broker SSE id for this entry.
      const brokerId = windowStart + i + 1;
      if (firstEventId === null) firstEventId = brokerId;
      lastEventId = brokerId;
    } catch {
      skipped++;
    }
  }

  return { entries, skipped_lines: skipped, first_event_id: firstEventId, last_event_id: lastEventId };
}

// --- Repo grouping helpers (exported for testing) ---

export interface RepoGroupCron {
  readonly name: string;
  readonly schedule: string;
  readonly paused: boolean;
  readonly next_fire: string | null;
}

export interface RepoGroup {
  readonly repo: string;
  readonly active_sessions: SessionSummary[];
  readonly terminal_sessions: SessionSummary[];
  readonly terminal_total: number;
  readonly cron: RepoGroupCron | null;
  readonly open_pr_count: number;
  readonly closed_pr_count: number;
}

/**
 * Group sessions by repo using config.repos as the canonical repo list.
 *
 * Pure function — all data passed in for testability.
 *
 * @param sessions - All sessions from sessionFiles.listSessions()
 * @param repos - Configured repos (defines the full set of sections)
 * @param cronEntries - Cron configuration entries
 * @param cronStates - Persisted cron pause states
 * @param perRepoLimit - Max terminal sessions per repo section
 * @param waitingForFn - Function to derive waiting_for for active sessions
 * @param now - Reference time for next_fire computation (defaults to current time)
 */
export function groupSessionsByRepo(
  sessions: SessionMeta[],
  repos: readonly RepoConfig[],
  cronEntries: readonly CronConfig[],
  cronStates: readonly CronState[],
  perRepoLimit: number,
  waitingForFn: (meta: SessionMeta) => string | undefined,
  now: Date = new Date(),
): RepoGroup[] {
  // Build a map of repo full name → sessions
  const sessionsByRepo = new Map<string, SessionMeta[]>();
  for (const session of sessions) {
    const repoName = session.repo;
    if (repoName === undefined) continue;
    const existing = sessionsByRepo.get(repoName);
    if (existing !== undefined) {
      existing.push(session);
    } else {
      sessionsByRepo.set(repoName, [session]);
    }
  }

  // Build cron state lookup
  const cronStateMap = new Map(cronStates.map(s => [s.name, s]));

  return repos.map(repo => {
    const repoFullName = `${repo.owner}/${repo.name}`;
    const repoSessions = sessionsByRepo.get(repoFullName) ?? [];

    // Split into active and terminal
    const active: SessionMeta[] = [];
    const terminal: SessionMeta[] = [];
    for (const s of repoSessions) {
      if (s.status === 'active') {
        active.push(s);
      } else {
        terminal.push(s);
      }
    }

    // Sort terminal by created_at descending
    terminal.sort((a, b) => b.created_at - a.created_at);

    // Slice terminal to perRepoLimit
    const terminalPage = terminal.slice(0, perRepoLimit);

    // Find matching cron entry for this repo
    const cronEntry = cronEntries.find(e => e.repo === repoFullName);
    let cron: RepoGroupCron | null = null;
    if (cronEntry !== undefined) {
      const state = cronStateMap.get(cronEntry.name);
      const paused = state !== undefined && state.paused;
      let nextFire: string | null = null;
      if (!paused) {
        const next = getNextCronFire(cronEntry.schedule, now);
        nextFire = next !== null ? next.toISOString() : null;
      }
      cron = {
        name: cronEntry.name,
        schedule: cronEntry.schedule,
        paused,
        next_fire: nextFire,
      };
    }

    // Compute open and closed PR counts across all sessions for this repo.
    // A PR is "open" only when the session is still active and the PR has no merged_at.
    // Everything else (completed/abandoned session, or merged_at set) is "closed/merged".
    // This correctly handles legacy sessions that pre-date the merged_at field — they are
    // terminal sessions, so their PRs count as closed regardless of merged_at.
    let openPrCount = 0;
    let closedPrCount = 0;
    const seenPrs = new Set<string>();
    for (const s of repoSessions) {
      const isActive = s.status === 'active';
      for (const pr of s.prs) {
        const key = `${pr.repo}#${pr.pr_number}`;
        if (seenPrs.has(key)) continue;
        seenPrs.add(key);
        if (isActive && pr.merged_at === undefined) {
          openPrCount++;
        } else {
          closedPrCount++;
        }
      }
    }

    return {
      repo: repoFullName,
      active_sessions: active.map(m => metaToSummary(m, waitingForFn(m))),
      terminal_sessions: terminalPage.map(m => metaToSummary(m, waitingForFn(m))),
      terminal_total: terminal.length,
      cron,
      open_pr_count: openPrCount,
      closed_pr_count: closedPrCount,
    };
  });
}

/**
 * Validate per_repo_limit query parameter. Returns validated number or null for invalid.
 */
export function validatePerRepoLimit(value: string): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 50) return null;
  return n;
}

// --- Overview endpoint helpers (spa-polish ROADMAP 87) ---

/** A recent-PR row in the `GET /overview` response (Req 1.2). */
export interface OverviewRecentPr {
  readonly title: string;
  readonly repo: string;
  readonly url: string;
  readonly state: string;
  readonly opened_at: string; // ISO 8601
}

/** A cron-summary row in the `GET /overview` response (Req 1.2, 1.5). */
export interface OverviewCronSummary {
  readonly name: string;
  readonly repo: string;
  readonly schedule: string;
  readonly state: 'active' | 'paused' | 'error';
  readonly next_fire: string | null;
  /**
   * ISO 8601 UTC string of the most recent successful cron fire, or `null`
   * when the cron has never fired (e.g. freshly configured or DB was wiped).
   * Set by `handleCronFire` → `db.setLastFiredAt` immediately after a session
   * or continuous run is successfully created. See BACKLOG.md § P2.53.
   */
  readonly last_fired_at: string | null;
}

/** Token expiry condition shape for the `GET /overview` response (BACKLOG.md § P2.33). */
export interface TokenExpiryCondition {
  readonly days_remaining: number;
  readonly severity: 'warn' | 'error';
  readonly expires_at: string;
}

/**
 * A single recent processed webhook event as surfaced in the `GET /overview`
 * response (BACKLOG.md § P2.47).
 */
export interface OverviewRecentEvent {
  /** The raw GitHub event type, e.g. `check_run`, `issue_comment`. */
  readonly event_type: string;
  /** Repository in `owner/repo` format. */
  readonly repo: string;
  /** Pull request number, or `null` when the event is not PR-scoped. */
  readonly pr_number: number | null;
  /**
   * Whether processing this event triggered an agent wake (`wake_triggered = 1`
   * in the DB). `false` when `wake_triggered = 0` or `NULL`.
   */
  readonly wake_triggered: boolean;
  /** Unix epoch seconds when the event was received. */
  readonly received_at: number;
}

/** Per-repo session activity row in the `GET /overview` response (BACKLOG.md § P2.45). */
export interface OverviewSessionsByRepo {
  /** Repository in `owner/repo` format. */
  readonly repo: string;
  /** Number of sessions currently in `status='active'`. */
  readonly active: number;
  /**
   * Number of sessions that reached a terminal state (`completed`, `failed`,
   * or `abandoned`) in the last 24 hours, identified by `completed_at >= nowS - 86400`.
   */
  readonly completed_24h: number;
  /**
   * Unix epoch seconds of the most recently created session for this repo,
   * across all statuses. Lets operators verify cron schedules are firing: a
   * stale timestamp is the first signal something is wrong. `null` when no
   * sessions exist for the repo (defensive; grouping logic ensures at least one
   * session exists per entry). See BACKLOG.md § P2.48.
   */
  readonly last_started_at: number | null;
}

/**
 * Compute per-repo session activity from the full session list.
 *
 * Groups all sessions that have a non-null `repo` field, counts active and
 * recently-terminal sessions per repo, tracks the most recently created session
 * per repo, sorts descending by `active` then `completed_24h`, and returns at
 * most `maxRows` rows (default 10) to avoid response bloat in large multi-repo
 * deployments.
 *
 * Pure — takes all inputs as parameters for direct testability.
 */
export function computeSessionsByRepo(
  sessions: Array<{ repo?: string; status: string; completed_at: number | null; created_at: number }>,
  nowS: number,
  maxRows = 10,
): OverviewSessionsByRepo[] {
  const cutoffS = nowS - 86400;
  const map = new Map<string, { active: number; completed_24h: number; last_started_at: number | null }>();

  for (const s of sessions) {
    if (s.repo === undefined || s.repo === null || s.repo === '') continue;
    const row = map.get(s.repo) ?? { active: 0, completed_24h: 0, last_started_at: null };
    if (s.status === 'active') {
      row.active += 1;
    } else if (
      s.completed_at !== null &&
      s.completed_at >= cutoffS
    ) {
      row.completed_24h += 1;
    }
    if (row.last_started_at === null || s.created_at > row.last_started_at) {
      row.last_started_at = s.created_at;
    }
    map.set(s.repo, row);
  }

  const result: OverviewSessionsByRepo[] = [];
  for (const [repo, counts] of map) {
    result.push({ repo, active: counts.active, completed_24h: counts.completed_24h, last_started_at: counts.last_started_at });
  }

  result.sort((a, b) => {
    const diff = b.active - a.active;
    return diff !== 0 ? diff : b.completed_24h - a.completed_24h;
  });

  return result.slice(0, maxRows);
}

/**
 * Collect the most recent processed webhook events from the `events` table,
 * ordered by `received_at DESC`, capped at `limit` rows (default 10).
 *
 * Returns an empty array when `db` is absent, the query fails, or no processed
 * events exist. Pure — takes all inputs as parameters for direct testability.
 * See BACKLOG.md § P2.47.
 */
export function collectRecentEvents(db: Database | undefined, limit = 10): OverviewRecentEvent[] {
  if (db === undefined) return [];
  try {
    const rows = db
      .raw()
      .prepare<[number]>(
        `SELECT event_type, repo, pr_number, wake_triggered, received_at
         FROM events
         WHERE processed_at IS NOT NULL
         ORDER BY received_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
        event_type: string;
        repo: string;
        pr_number: number | null;
        wake_triggered: number | null;
        received_at: number;
      }>;
    return rows.map((r) => ({
      event_type: r.event_type,
      repo: r.repo,
      pr_number: r.pr_number ?? null,
      wake_triggered: r.wake_triggered === 1,
      received_at: r.received_at,
    }));
  } catch {
    return [];
  }
}

/**
 * Collect currently-queued tasks from the `tasks` table, ordered by
 * `created_at ASC` (oldest-enqueued first), capped at `limit` rows (default 10).
 *
 * Returns an empty array when `db` is absent, the tasks table is unavailable
 * (optional feature), the query fails, or no tasks are in the `queued` state.
 * Pure — takes all inputs as parameters for direct testability.
 * See BACKLOG.md § P2.60.
 */
export function collectQueuedTasks(db: Database | undefined, limit = 10): OverviewQueuedTask[] {
  if (db === undefined) return [];
  try {
    const rows = db
      .raw()
      .prepare<[number]>(
        `SELECT id, repo, title, created_at
         FROM tasks
         WHERE state = 'queued'
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(limit) as Array<{
        id: string;
        repo: string;
        title: string;
        created_at: number;
      }>;
    return rows.map((r) => ({
      id_prefix: r.id.slice(0, 8),
      repo: r.repo,
      title: r.title,
      created_at: Math.floor(r.created_at / 1000), // ms → seconds
    }));
  } catch {
    return [];
  }
}

/** The `GET /overview` response body (Req 1.2). */
export interface OverviewResponse {
  readonly active_sessions: number;
  readonly queue_depth: number;
  readonly recent_prs: OverviewRecentPr[];
  readonly cron_summary: OverviewCronSummary[];
  readonly health: 'healthy' | 'degraded';
  readonly version: string;
  readonly uptime_s: number;
  /**
   * Count of rows in the `pending_wakes` table — deferred rate-limited wake
   * events waiting for the cooldown window to elapse. Useful for operators to
   * see whether any wake events are queued. Always `>= 0`.
   * See BACKLOG.md § P2.34.
   */
  readonly pending_wakes_count: number;
  /**
   * Count of events processed (i.e. `processed_at IS NOT NULL`) in the last
   * 24 hours (received_at >= now - 86400). Gives operators a fast health
   * signal: a count of 0 on a busy repo suggests the webhook pipeline may be
   * broken. Always `>= 0`. See BACKLOG.md § P2.37.
   */
  readonly events_processed_24h: number;
  /**
   * Count of tasks that reached `state = 'succeeded'` in the last 24 hours
   * (updated_at >= (now_s - 86400) * 1000). Returns 0 when the tasks table is
   * unavailable (the tasks feature is optional). Always `>= 0`.
   * See BACKLOG.md § P2.42.
   */
  readonly tasks_succeeded_24h: number;
  /**
   * Count of tasks that reached `state = 'failed'` in the last 24 hours
   * (updated_at >= (now_s - 86400) * 1000). Returns 0 when the tasks table is
   * unavailable (the tasks feature is optional). Always `>= 0`.
   * See BACKLOG.md § P2.42.
   */
  readonly tasks_failed_24h: number;
  /**
   * Present when the daemon has detected a config change that requires a
   * restart to take effect (e.g. `port`, `kiroPath`). Mirrors the shape from
   * `GET /health`. Absent when no restart is required.
   */
  readonly restart_required?: { readonly fields: string[]; readonly since: string };
  /**
   * Present when `config.tokenExpiresAt` is set and the PAT is within 14 days
   * of expiry (severity `'warn'` at 7–14 days, `'error'` at ≤ 2 days or
   * already expired). Absent when expiry is > 14 days away or not configured.
   * See BACKLOG.md § P2.33.
   */
  readonly token_expiry?: TokenExpiryCondition;
  /**
   * Active and recently-stopped continuous runs, keyed by repo. Present when
   * the continuous runner is wired into the web layer; absent otherwise (e.g.
   * in tests that don't supply the getter). See BACKLOG.md § P2.35.
   */
  readonly continuous_runs?: ContinuousRunDTO[];
  /**
   * Per-repo session activity breakdown. Always an array (never undefined);
   * empty when no sessions have a non-null `repo` field. Sorted by active
   * count descending, then by 24h-terminal count descending; capped at 10
   * rows. See BACKLOG.md § P2.45.
   */
  readonly active_sessions_by_repo: OverviewSessionsByRepo[];
  /**
   * The most recent processed webhook events, ordered by `received_at DESC`,
   * capped at 10. Always present (never undefined); empty when no events have
   * been processed yet. Each row carries the event type, repo, PR number (or
   * null for non-PR events), wake outcome, and timestamp. Useful for operators
   * to confirm the webhook pipeline is receiving and processing events.
   * See BACKLOG.md § P2.47.
   */
  readonly recent_events: OverviewRecentEvent[];
  /**
   * The currently-queued tasks, ordered by `created_at ASC` (oldest first),
   * capped at 10. Each row carries the task ID (prefix), repo, title, and
   * creation timestamp. Always present (never undefined); empty when no tasks
   * are in the `queued` state. Gives operators a fast view of what's waiting
   * in the work queue without leaving the dashboard.
   * See BACKLOG.md § P2.60.
   */
  readonly queued_tasks: OverviewQueuedTask[];
}

/**
 * A single queued task as surfaced in the `GET /overview` response
 * (BACKLOG.md § P2.60).
 */
export interface OverviewQueuedTask {
  /** First 8 characters of the ULID task id — enough to identify it. */
  readonly id_prefix: string;
  /** Repository in `owner/repo` format. */
  readonly repo: string;
  /** Short human-readable title from the task record. */
  readonly title: string;
  /** Unix epoch seconds when the task was created. */
  readonly created_at: number;
}

/**
 * A cron state row as consumed by `buildCronSummary`. The persisted
 * `cron_state` table now carries `last_fired_at` (BACKLOG.md § P2.53).
 * `last_status` remains optional for forward-compatibility.
 */
export interface CronSummarySource {
  readonly name: string;
  readonly paused: boolean;
  readonly last_status?: string;
  /** Unix epoch seconds of the most recent fire, or undefined/null when never fired. */
  readonly lastFiredAt?: number | null;
}

/**
 * Map each configured cron to its summary row, deriving `state` error-first
 * (Req 1.5 / 13.3): `IF last_status === 'failed' THEN 'error' ELSE IF paused
 * THEN 'paused' ELSE 'active'`. `next_fire` is the next scheduled fire time as
 * an ISO 8601 string, or `null` when paused or unknown.
 *
 * `last_fired_at` is the ISO 8601 string of the most recent fire, or `null`
 * when the cron has never fired. See BACKLOG.md § P2.53.
 *
 * Pure — all data is passed in for testability.
 */
export function buildCronSummary(
  cronConfig: readonly CronConfig[],
  cronStates: readonly CronSummarySource[],
  now: Date = new Date(),
): OverviewCronSummary[] {
  const stateByName = new Map(cronStates.map(s => [s.name, s]));
  return cronConfig.map(cron => {
    const state = stateByName.get(cron.name);
    const paused = state !== undefined && state.paused;
    const failed = state !== undefined && state.last_status === 'failed';
    const derived: OverviewCronSummary['state'] = failed
      ? 'error'
      : paused
        ? 'paused'
        : 'active';
    let nextFire: string | null = null;
    if (!paused) {
      const next = getNextCronFire(cron.schedule, now);
      nextFire = next !== null ? next.toISOString() : null;
    }
    const lastFiredAtS = state?.lastFiredAt ?? null;
    const lastFiredAt: string | null = lastFiredAtS !== null && lastFiredAtS !== undefined
      ? new Date(lastFiredAtS * 1000).toISOString()
      : null;
    return {
      name: cron.name,
      repo: cron.repo,
      schedule: cron.schedule,
      state: derived,
      next_fire: nextFire,
      last_fired_at: lastFiredAt,
    };
  });
}

/**
 * Compute overall daemon health (Req 1.6). Returns `'degraded'` when any cron
 * is `paused` or `error`, OR any active session was created more than 2h ago;
 * otherwise `'healthy'`. There is no `'error'` health output: a crashed daemon
 * cannot respond, so "down" is observed client-side as a failed fetch.
 *
 * Pure — the reference time (`nowS`, unix seconds) is injected.
 */
export function computeHealth(input: {
  cronSummary: readonly OverviewCronSummary[];
  activeSessions: readonly { created_at: number }[];
  nowS: number;
}): 'healthy' | 'degraded' {
  const { cronSummary, activeSessions, nowS } = input;
  for (const cron of cronSummary) {
    if (cron.state === 'paused' || cron.state === 'error') return 'degraded';
  }
  const staleBefore = nowS - 7200; // 2h
  for (const s of activeSessions) {
    if (s.created_at < staleBefore) return 'degraded';
  }
  return 'healthy';
}

/**
 * Shape recent PRs from session PR registrations (Req 1.2). `state` is
 * `'merged'` when `merged_at` is set, else `'open'`; `title` is derived as
 * `repo#number` (no fabricated data); `opened_at` is the registration time as
 * an ISO 8601 string. `registered_at`/`merged_at` are unix SECONDS (see
 * `src/session-mgr.ts`), so they are scaled to milliseconds for `Date`. The
 * newest PR (by `registered_at`) comes first.
 *
 * Pure — all data is passed in for testability.
 */
export function collectRecentPrs(sessions: readonly SessionMeta[]): OverviewRecentPr[] {
  const rows: Array<OverviewRecentPr & { readonly _ts: number }> = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    for (const pr of s.prs) {
      const key = `${pr.repo}#${pr.pr_number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        title: `${pr.repo}#${pr.pr_number}`,
        repo: pr.repo,
        url: `https://github.com/${pr.repo}/pull/${pr.pr_number}`,
        state: pr.merged_at !== undefined ? 'merged' : 'open',
        opened_at: new Date(pr.registered_at * 1000).toISOString(),
        _ts: pr.registered_at,
      });
    }
  }
  rows.sort((a, b) => b._ts - a._ts);
  return rows.map(({ _ts, ...rest }) => rest);
}

// --- Route factory ---

export function createWebRoutes(deps: {
  sessionMgr: SessionManager;
  sessionFiles: SessionFiles;
  sseBroker: SSEBroker;
  rootDir: string;
  log: Logger;
  shuttingDown: () => boolean;
  config?: AgentRouterConfig;
  tokenStore?: TokenStore;
  db?: Database;
  /**
   * Getter for the current restart-required condition. When present and
   * returning a non-null value, `GET /overview` includes `restart_required`
   * in the response body so the SPA can surface an operator alert.
   */
  restartRequired?: () => RestartRequiredCondition | null;
  /**
   * Getter for the current token expiry condition (BACKLOG.md § P2.33). When
   * present and returning a non-null value, `GET /overview` includes
   * `token_expiry` in the response body so the SPA can surface a PAT expiry
   * banner. Returns null when expiry is > 14 days away or not configured.
   */
  tokenExpiry?: () => TokenExpiryCondition | null;
  /**
   * Getter for the current list of continuous runs (BACKLOG.md § P2.35). When
   * present, `GET /overview` includes `continuous_runs` in the response body
   * so the SPA can surface active and recently-stopped continuous runs. When
   * absent, the field is omitted from the response (backwards compat for tests
   * that don't supply a continuous runner).
   */
  continuousRuns?: () => ContinuousRunDTO[];
}): Hono<WebEnv> {
  const { sessionMgr, sessionFiles, sseBroker, rootDir, log, shuttingDown, config, tokenStore, db } = deps;
  const app = new Hono<WebEnv>();

  // --- Overview endpoint state (spa-polish ROADMAP 87) ---
  // Captured once so `uptime_s` reflects the daemon's process lifetime and the
  // version is read from disk only once (Req 1.7).
  const overviewStartedAt = Date.now();
  const overviewVersion: string = (() => {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const pkgPath = path.resolve(here, '..', 'package.json');
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      return typeof parsed.version === 'string' ? parsed.version : 'unknown';
    } catch {
      return 'unknown';
    }
  })();

  /**
   * Count tasks in the `'queued'` state in the task DB (Req 1.4). The task
   * tables share the main DB connection (`db.raw()`), so this is a direct count
   * query. Returns `0` when the DB or the `tasks` table is unavailable (the
   * tasks feature is optional); never parses `ROADMAP.md`.
   */
  function computeQueueDepth(): number {
    if (db === undefined) return 0;
    try {
      const row = db
        .raw()
        .prepare(`SELECT count(*) AS n FROM tasks WHERE state = 'queued'`)
        .get() as { n?: number } | undefined;
      return typeof row?.n === 'number' ? row.n : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Count rows in the `pending_wakes` table — deferred rate-limited wake
   * events waiting for the cooldown window to elapse (BACKLOG.md § P2.34).
   * Returns `0` when the DB is unavailable or the table cannot be read.
   */
  function countPendingWakes(): number {
    if (db === undefined) return 0;
    try {
      const row = db
        .raw()
        .prepare(`SELECT count(*) AS n FROM pending_wakes`)
        .get() as { n?: number } | undefined;
      return typeof row?.n === 'number' ? row.n : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Count events processed in the last 24 hours — rows in the `events` table
   * with `processed_at IS NOT NULL AND received_at >= nowS - 86400`
   * (BACKLOG.md § P2.37). Returns `0` when the DB is unavailable or the table
   * cannot be read.
   */
  function countEventsProcessed24h(nowS: number): number {
    if (db === undefined) return 0;
    try {
      const cutoff = nowS - 86400;
      const row = db
        .raw()
        .prepare(
          `SELECT count(*) AS n FROM events WHERE processed_at IS NOT NULL AND received_at >= ?`,
        )
        .get(cutoff) as { n?: number } | undefined;
      return typeof row?.n === 'number' ? row.n : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Count tasks that reached `state = 'succeeded'` in the last 24 hours —
   * rows in the `tasks` table with `state = 'succeeded' AND updated_at >=
   * (nowS - 86400) * 1000` (tasks use unix-ms timestamps).
   * Returns `0` when the DB is unavailable or the `tasks` table cannot be read
   * (the tasks feature is optional). See BACKLOG.md § P2.42.
   */
  function countTasksSucceeded24h(nowS: number): number {
    if (db === undefined) return 0;
    try {
      const cutoffMs = (nowS - 86400) * 1000;
      const row = db
        .raw()
        .prepare(
          `SELECT count(*) AS n FROM tasks WHERE state = 'succeeded' AND updated_at >= ?`,
        )
        .get(cutoffMs) as { n?: number } | undefined;
      return typeof row?.n === 'number' ? row.n : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Count tasks that reached `state = 'failed'` in the last 24 hours —
   * rows in the `tasks` table with `state = 'failed' AND updated_at >=
   * (nowS - 86400) * 1000` (tasks use unix-ms timestamps).
   * Returns `0` when the DB is unavailable or the `tasks` table cannot be read
   * (the tasks feature is optional). See BACKLOG.md § P2.42.
   */
  function countTasksFailed24h(nowS: number): number {
    if (db === undefined) return 0;
    try {
      const cutoffMs = (nowS - 86400) * 1000;
      const row = db
        .raw()
        .prepare(
          `SELECT count(*) AS n FROM tasks WHERE state = 'failed' AND updated_at >= ?`,
        )
        .get(cutoffMs) as { n?: number } | undefined;
      return typeof row?.n === 'number' ? row.n : 0;
    } catch {
      return 0;
    }
  }

  // GET /sessions
  app.get('/sessions', (c) => {
    const statusParam = c.req.query('status');
    const sinceParam = c.req.query('since');
    const limitParam = c.req.query('limit');
    const offsetParam = c.req.query('offset');
    const repoParam = c.req.query('repo');

    let status: SessionMeta['status'] | undefined;
    if (statusParam !== undefined) {
      if (!validateStatus(statusParam)) {
        return c.json(errorEnvelope('invalid_param', 'Invalid status value', { param: 'status', constraint: 'must be one of: active, completed, abandoned, failed' }), 400);
      }
      status = statusParam;
    }

    let since: number | undefined;
    if (sinceParam !== undefined) {
      const parsed = validateSince(sinceParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid since value', { param: 'since', constraint: 'must be a non-negative integer' }), 400);
      }
      since = parsed;
    }

    let limit = 20;
    if (limitParam !== undefined) {
      const parsed = validateLimit(limitParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid limit value', { param: 'limit', constraint: 'must be an integer between 1 and 500' }), 400);
      }
      limit = parsed;
    }

    let offset = 0;
    if (offsetParam !== undefined) {
      const parsed = validateOffset(offsetParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid offset value', { param: 'offset', constraint: 'must be a non-negative integer' }), 400);
      }
      offset = parsed;
    }

    // Validate repo param format if provided
    if (repoParam !== undefined && !validateRepo(repoParam)) {
      return c.json(errorEnvelope('invalid_param', 'Invalid repo value', { param: 'repo', constraint: 'must contain "/" (format: owner/name)' }), 400);
    }

    let sessions = sessionFiles.listSessions();

    // Filter by repo when specified
    if (repoParam !== undefined) {
      sessions = sessions.filter(s => s.repo === repoParam);
    }

    const waitingForFn = (meta: SessionMeta): string | undefined => {
      if (meta.status !== 'active') return undefined;
      const streamPath = path.join(rootDir, 'sessions', meta.session_id, 'stream.log');
      const lastType = getLastStreamEntryType(streamPath);
      return deriveWaitingFor(lastType);
    };

    const result = paginateSessions(sessions, status, since, limit, offset, waitingForFn);
    return c.json(result);
  });

  // GET /repos/sessions — grouped sessions by repo
  app.get('/repos/sessions', (c) => {
    if (!config || !db) {
      return c.json(errorEnvelope('not_configured', 'Repos endpoint requires config and database'), 503);
    }

    const perRepoLimitParam = c.req.query('per_repo_limit');
    let perRepoLimit = 5;
    if (perRepoLimitParam !== undefined) {
      const parsed = validatePerRepoLimit(perRepoLimitParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid per_repo_limit value', { param: 'per_repo_limit', constraint: 'must be an integer between 1 and 50' }), 400);
      }
      perRepoLimit = parsed;
    }

    const sessions = sessionFiles.listSessions();
    const cronStates = db.getAllCronStates();

    const waitingForFn = (meta: SessionMeta): string | undefined => {
      if (meta.status !== 'active') return undefined;
      const streamPath = path.join(rootDir, 'sessions', meta.session_id, 'stream.log');
      const lastType = getLastStreamEntryType(streamPath);
      return deriveWaitingFor(lastType);
    };

    const repos = groupSessionsByRepo(
      sessions,
      config.repos,
      config.cron,
      cronStates,
      perRepoLimit,
      waitingForFn,
    );

    return c.json({ repos });
  });

  // GET /repos/:repo/sessions — per-repo terminal session pagination
  app.get('/repos/:repo/sessions', (c) => {
    if (!config) {
      return c.json(errorEnvelope('not_configured', 'Repos endpoint requires config'), 503);
    }

    const repoParam = decodeURIComponent(c.req.param('repo'));

    // Validate that repo matches a configured repo
    const matchedRepo = config.repos.find(r => `${r.owner}/${r.name}` === repoParam);
    if (matchedRepo === undefined) {
      return c.json(errorEnvelope('repo_not_found', `Repo "${repoParam}" is not configured`), 404);
    }

    const limitParam = c.req.query('limit');
    let limit = 5;
    if (limitParam !== undefined) {
      const parsed = validatePerRepoLimit(limitParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid limit value', { param: 'limit', constraint: 'must be an integer between 1 and 50' }), 400);
      }
      limit = parsed;
    }

    const offsetParam = c.req.query('offset');
    let offset = 0;
    if (offsetParam !== undefined) {
      const parsed = validateOffset(offsetParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid offset value', { param: 'offset', constraint: 'must be a non-negative integer' }), 400);
      }
      offset = parsed;
    }

    const sessions = sessionFiles.listSessions();

    // Filter to target repo, exclude active, sort by created_at desc
    const repoFullName = `${matchedRepo.owner}/${matchedRepo.name}`;
    const repoSessions = sessions.filter(s => s.repo === repoFullName && s.status !== 'active');
    repoSessions.sort((a, b) => b.created_at - a.created_at);

    const total = repoSessions.length;
    const page = repoSessions.slice(offset, offset + limit);

    const waitingForFn = (meta: SessionMeta): string | undefined => {
      if (meta.status !== 'active') return undefined;
      const streamPath = path.join(rootDir, 'sessions', meta.session_id, 'stream.log');
      const lastType = getLastStreamEntryType(streamPath);
      return deriveWaitingFor(lastType);
    };

    return c.json({
      repo: repoFullName,
      sessions: page.map(m => metaToSummary(m, waitingForFn(m))),
      total,
      offset,
      limit,
    });
  });

  // GET /projects
  app.get('/projects', (c) => {
    if (!config) {
      return c.json(errorEnvelope('not_configured', 'Projects endpoint requires config'), 503);
    }

    const sessions = sessionFiles.listSessions();
    const configRepos = config.repos;
    const allRepoNames = configRepos.map(r => `${r.owner}/${r.name}`);
    const projectDefs: ProjectConfig[] = config.projects ?? [];

    // Compute per-repo session counts
    const repoSessionCounts = new Map<string, RepoSessionCounts>();
    for (const session of sessions) {
      const repoName = session.repo;
      if (repoName === undefined) continue;
      const existing = repoSessionCounts.get(repoName);
      const isActive = session.status === 'active';
      const isFailed = session.status === 'failed' || session.status === 'abandoned';
      const createdAt = new Date(session.created_at);

      if (existing !== undefined) {
        if (isActive) existing.active++;
        if (isFailed) existing.failed++;
        if (existing.lastSessionAt === null || createdAt > existing.lastSessionAt) {
          existing.lastSessionAt = createdAt;
        }
      } else {
        repoSessionCounts.set(repoName, {
          active: isActive ? 1 : 0,
          failed: isFailed ? 1 : 0,
          lastSessionAt: createdAt,
        });
      }
    }

    // Build repo configs for token coverage
    const repoConfigs = configRepos.map(r => ({
      fullName: `${r.owner}/${r.name}`,
      hasToken: r.token !== undefined,
    }));
    const hasDefaultToken = config.defaultGithubToken !== undefined;

    // Partition repos
    const { ungrouped } = partitionRepos(allRepoNames, projectDefs);

    // Build project responses
    const projects = projectDefs.map(proj => {
      const health = computeProjectHealth(repoSessionCounts, proj.repos);
      const tokenCoverage = computeTokenCoverage(proj.repos, repoConfigs, hasDefaultToken);
      const repos = proj.repos.map(repoFullName => {
        const counts = repoSessionCounts.get(repoFullName);
        const hasToken = repoConfigs.find(r => r.fullName === repoFullName)?.hasToken ?? false;
        return {
          fullName: repoFullName,
          activeSessions: counts?.active ?? 0,
          hasToken: hasToken || hasDefaultToken,
        };
      });
      return {
        name: proj.name,
        health,
        tokenCoverage,
        repos,
      };
    });

    // Build ungrouped repo status
    const ungroupedRepos = ungrouped.map(repoFullName => {
      const counts = repoSessionCounts.get(repoFullName);
      const hasToken = repoConfigs.find(r => r.fullName === repoFullName)?.hasToken ?? false;
      return {
        fullName: repoFullName,
        activeSessions: counts?.active ?? 0,
        hasToken: hasToken || hasDefaultToken,
      };
    });

    return c.json({ projects, ungrouped: ungroupedRepos });
  });

  // GET /sessions/:id
  app.get('/sessions/:id', (c) => {
    const id = c.req.param('id');

    if (!sessionFiles.sessionExists(id)) {
      return c.json(errorEnvelope('session_not_found', `Session ${id} not found`), 404);
    }

    const linesParam = c.req.query('lines');
    let lines = 200;
    if (linesParam !== undefined) {
      const parsed = validateLines(linesParam);
      if (parsed === null) {
        return c.json(errorEnvelope('invalid_param', 'Invalid lines value', { param: 'lines', constraint: 'must be an integer between 1 and 2000' }), 400);
      }
      lines = parsed;
    }

    const meta = sessionFiles.readMeta(id);
    const streamPath = path.join(rootDir, 'sessions', id, 'stream.log');
    const { entries, skipped_lines, first_event_id, last_event_id } = tailStreamLog(streamPath, lines);

    return c.json({ meta, entries, skipped_lines, first_event_id, last_event_id });
  });

  // GET /sessions/:id/stream
  app.get('/sessions/:id/stream', (c) => {
    const id = c.req.param('id');

    if (!sessionFiles.sessionExists(id)) {
      return c.json(errorEnvelope('session_not_found', `Session ${id} not found`), 404);
    }

    const lastEventIdHeader = c.req.header('last-event-id');
    let lastEventId: number | undefined;
    if (lastEventIdHeader !== undefined) {
      const parsed = parseInt(lastEventIdHeader, 10);
      if (!isNaN(parsed) && parsed > 0) {
        lastEventId = parsed;
      }
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    // Initial flush: comment line + retry hint so proxies open the stream promptly
    writer.write(encoder.encode(':ok\nretry: 1000\n\n')).catch(() => {});

    const clientId = sseBroker.subscribe(
      id,
      lastEventId,
      (chunk: string) => { writer.write(encoder.encode(chunk)).catch(() => {}); },
      () => { writer.close().catch(() => {}); },
    );

    // Clean up on client disconnect
    c.req.raw.signal.addEventListener('abort', () => {
      sseBroker.unsubscribe(id, clientId);
      writer.close().catch(() => {});
    });

    return new Response(readable as ReadableStream<Uint8Array>, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        'Connection': 'keep-alive',
      },
    });
  });

  // POST /sessions/:id/inject
  app.post('/sessions/:id/inject', async (c) => {
    const id = c.req.param('id');
    const auth: AuthResult = c.get('auth');

    if (shuttingDown()) {
      return c.json(errorEnvelope('shutting_down', 'Server is shutting down'), 503);
    }

    if (!sessionFiles.sessionExists(id)) {
      return c.json(errorEnvelope('session_not_found', `Session ${id} not found`), 404);
    }

    const meta = sessionFiles.readMeta(id);
    if (meta.status !== 'active') {
      return c.json(errorEnvelope('session_not_active', 'Session is not active', { status: meta.status }), 409);
    }

    const handle = sessionMgr.getActiveSession(id);
    if (handle === null) {
      return c.json(errorEnvelope('session_not_resident', 'Session has no live process'), 409);
    }

    const body = await c.req.json();
    const result = validatePrompt(body);
    if (!result.valid) {
      return c.json(errorEnvelope('invalid_body', result.reason), 400);
    }

    // Log actor before enqueue
    try {
      sessionFiles.appendStream(id, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'web_inject',
        actor: auth.actor,
      });
    } catch {
      return c.json(errorEnvelope('logging_failed', 'Failed to write audit log'), 500);
    }

    // Fire-and-forget enqueue
    handle.turnQueue.enqueue(result.prompt, 'web', auth.actor).catch(() => {
      // Failure logged by turn queue itself as prompt_injection_failed
    });

    return c.json({ accepted: true }, 202);
  });

  // POST /sessions/:id/interrupt
  app.post('/sessions/:id/interrupt', (c) => {
    const id = c.req.param('id');
    const auth: AuthResult = c.get('auth');

    if (shuttingDown()) {
      return c.json(errorEnvelope('shutting_down', 'Server is shutting down'), 503);
    }

    if (!sessionFiles.sessionExists(id)) {
      return c.json(errorEnvelope('session_not_found', `Session ${id} not found`), 404);
    }

    const meta = sessionFiles.readMeta(id);
    if (meta.status !== 'active') {
      return c.json(errorEnvelope('session_not_active', 'Session is not active', { status: meta.status }), 409);
    }

    const handle = sessionMgr.getActiveSession(id);
    if (handle === null) {
      return c.json(errorEnvelope('session_not_resident', 'Session has no live process'), 409);
    }

    // Log actor
    try {
      sessionFiles.appendStream(id, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'web_interrupt',
        actor: auth.actor,
      });
    } catch {
      return c.json(errorEnvelope('logging_failed', 'Failed to write audit log'), 500);
    }

    // Fire cancel — no-op if idle
    handle.acp.cancel();

    return c.json({ ok: true }, 200);
  });

  // POST /sessions/:id/kill
  app.post('/sessions/:id/kill', async (c) => {
    const id = c.req.param('id');
    const auth: AuthResult = c.get('auth');

    if (shuttingDown()) {
      return c.json(errorEnvelope('shutting_down', 'Server is shutting down'), 503);
    }

    if (!sessionFiles.sessionExists(id)) {
      return c.json(errorEnvelope('session_not_found', `Session ${id} not found`), 404);
    }

    const meta = sessionFiles.readMeta(id);
    if (meta.status !== 'active') {
      return c.json(errorEnvelope('session_not_active', 'Session is not active', { status: meta.status }), 409);
    }

    const handle = sessionMgr.getActiveSession(id);
    if (handle === null) {
      return c.json(errorEnvelope('session_not_resident', 'Session has no live process'), 409);
    }

    // Log actor
    try {
      sessionFiles.appendStream(id, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'web_kill',
        actor: auth.actor,
      });
    } catch {
      return c.json(errorEnvelope('logging_failed', 'Failed to write audit log'), 500);
    }

    // Race terminateSession against 10s timeout
    const deadline = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000));
    const result = await Promise.race([
      sessionMgr.terminateSession(id, 'terminated_web', auth.actor).then(() => 'done' as const),
      deadline,
    ]);

    if (result === 'timeout') {
      return c.json(errorEnvelope('termination_timeout', 'ACP subprocess did not exit within 10 seconds'), 502);
    }

    return c.json({ ok: true }, 200);
  });

  // GET /config
  app.get('/config', (c) => {
    if (!config || !tokenStore || !db) {
      return c.json({ error: 'Configuration endpoint not available' }, 503);
    }
    try {
      const now = new Date();

      // Token health from the token store
      const tokenHealth = getTokenHealthSummary(tokenStore.getTokenMap(), now);

      // Cron schedule state
      const cronStates = db.getAllCronStates();
      const crons = getCronScheduleState(config.cron, cronStates, now);

      // Repos — expose name only, never secret values
      const repos = config.repos.map(r => ({
        name: `${r.owner}/${r.name}`,
        webhookSecretName: r.webhookSecret !== undefined
          ? `[configured]`
          : `WEBHOOK_SECRET_${r.owner}_${r.name}`,
      }));

      return c.json({
        sessionTimeouts: {
          inactivityMinutes: config.sessionTimeout.inactivityMinutes,
          maxLifetimeMinutes: config.sessionTimeout.maxLifetimeMinutes,
          gracePeriodAfterMergeSeconds: config.sessionTimeout.gracePeriodAfterMergeSeconds,
        },
        rateLimits: {
          perPRSeconds: config.rateLimit.perPRSeconds,
        },
        crons,
        tokens: tokenHealth,
        repos,
      });
    } catch (err) {
      log.error('Failed to assemble config response', { error: err instanceof Error ? err.message : String(err) });
      return c.json({ error: 'Failed to load configuration' }, 500);
    }
  });

  // GET /overview — read-only daemon summary for the SPA Overview dashboard
  // (spa-polish ROADMAP 87, Req 1). Registered at the unprefixed mount path
  // `/overview` (matching `/config`, `/sessions`); the Vite dev proxy forwards
  // it to the daemon. ALWAYS returns HTTP 200 with zero/empty fallbacks when a
  // data source is unavailable (Req 1.8) and never mutates state (Req 1.9).
  app.get('/overview', (c) => {
    const nowS = Math.floor(Date.now() / 1000);
    const sessions = sessionFiles.listSessions();
    const active = sessions.filter(s => s.status === 'active');

    const cronStates = db?.getAllCronStates() ?? [];
    const cronSummary = buildCronSummary(config?.cron ?? [], cronStates);
    const health = computeHealth({
      cronSummary,
      activeSessions: active.map(s => ({ created_at: s.created_at })),
      nowS,
    });

    // Include restart_required when the daemon has detected a config change
    // that requires a restart to take effect (BACKLOG.md § P2.30).
    const rrCondition = deps.restartRequired?.() ?? null;
    const restartRequired = rrCondition !== null
      ? { fields: rrCondition.fields, since: new Date(rrCondition.since).toISOString() }
      : undefined;

    // Include token_expiry when the PAT is within 14 days of expiry
    // (BACKLOG.md § P2.33). The getter returns null when expiry is ok or
    // not configured, so no field appears in the normal case.
    const teCondition = deps.tokenExpiry?.() ?? null;
    const tokenExpiry = teCondition !== null ? teCondition : undefined;

    // Include continuous_runs when the continuous runner is wired in
    // (BACKLOG.md § P2.35). When absent, the field is omitted.
    const continuousRuns = deps.continuousRuns?.();

    const body: OverviewResponse = {
      active_sessions: active.length,
      queue_depth: computeQueueDepth(),
      pending_wakes_count: countPendingWakes(),
      events_processed_24h: countEventsProcessed24h(nowS),
      tasks_succeeded_24h: countTasksSucceeded24h(nowS),
      tasks_failed_24h: countTasksFailed24h(nowS),
      recent_prs: collectRecentPrs(sessions),
      cron_summary: cronSummary,
      health,
      version: overviewVersion,
      uptime_s: Math.floor((Date.now() - overviewStartedAt) / 1000),
      active_sessions_by_repo: computeSessionsByRepo(sessions, nowS),
      recent_events: collectRecentEvents(db),
      queued_tasks: collectQueuedTasks(db),
      ...(restartRequired !== undefined ? { restart_required: restartRequired } : {}),
      ...(tokenExpiry !== undefined ? { token_expiry: tokenExpiry } : {}),
      ...(continuousRuns !== undefined ? { continuous_runs: continuousRuns } : {}),
    };

    return c.json(body);
  });

  return app;
}
