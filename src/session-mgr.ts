import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Database } from './db.js';
import type { Logger } from './log.js';
import type { SessionFiles, SessionPaths, PromptSource, StreamEntry, SessionMeta, BlockedMeta } from './session-files.js';
import type { EventQueue } from './queue.js';
import { createEventQueue } from './queue.js';
import type { ACPClient, ACPNotification, McpServerEntry } from './acp.js';
import type { SessionTimeoutConfig } from './config.js';
import { isCommentCommand, extractCommentIds } from './comment-tracker.js';
import type { GitHubClient, CheckRunSummary } from './github.js';
import type { VerifySessionFn, VerifyResult } from './verify-session.js';
import type { TurnQueue } from './turn-queue.js';
import { createTurnQueue } from './turn-queue.js';
import type { WorktreeManager } from './worktree-manager.js';
import type { TokenStore } from './token-store.js';
import { isValidRepoString } from './token-store.js';
import type { Reaper } from './reaper.js';
import { cleanBuildOutputs, type BuildCleanupDeps } from './build-cleanup.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// MCP server entry construction — pure helper for ACP session wiring
// ---------------------------------------------------------------------------

/**
 * Build the ACP MCP server entry for a session, or `undefined` when no daemon
 * socket is configured (graceful degradation — the session then runs without
 * the daemon's MCP tools, preserving pre-feature behavior).
 *
 * Pure — no I/O, no `process.env` reads. The `.ts`/`.js` and loader-URL
 * decisions live in `index.ts` (via `resolveMcpServerCommand`); this helper
 * only forwards whatever `command`/`commandArgs`/`serverPath` it is given and
 * assembles the `env` array. Callers pass any extra env variables to forward
 * (e.g. `GITHUB_API_BASE_URL`) via `extraEnv`.
 *
 * The entry's `env` is an ARRAY of `{ name, value }` pairs (the ACP stdio
 * shape), NOT a Record.
 */
export function buildMcpServerEntry(
  sessionId: string,
  daemonSocket: string | undefined,
  serverPath: string,
  command: string,
  commandArgs: string[],
  extraEnv?: Array<{ name: string; value: string }>,
): McpServerEntry | undefined {
  if (daemonSocket === undefined) return undefined;
  return {
    name: 'agent-router',
    command,
    args: [...commandArgs, serverPath],
    env: [
      { name: 'AGENT_ROUTER_SESSION_ID', value: sessionId },
      { name: 'AGENT_ROUTER_SOCKET', value: daemonSocket },
      ...(extraEnv ?? []),
    ],
  };
}

// ---------------------------------------------------------------------------
// read_repos parsing — pure functions for extracting read_repos from prompts
// ---------------------------------------------------------------------------

/** Result of parsing read_repos from a prompt's YAML frontmatter. */
export interface ReadReposParseResult {
  /** Valid read_repos entries (owner/repo format). Empty array if none found. */
  repos: string[];
  /** Invalid entries that failed validation (for diagnostics). */
  invalid: string[];
}

/**
 * Extract YAML frontmatter from the beginning of a prompt string.
 *
 * Frontmatter is delimited by `---` on the first line and a closing `---`
 * on a subsequent line. Returns the raw frontmatter content (without
 * delimiters), or undefined if no valid frontmatter is found.
 */
export function extractFrontmatter(prompt: string): string | undefined {
  // Frontmatter must start at the very beginning of the string
  if (!prompt.startsWith('---')) return undefined;

  // Find the closing delimiter. The opening `---` may have trailing whitespace
  // or a newline immediately after it.
  const firstNewline = prompt.indexOf('\n');
  if (firstNewline === -1) return undefined;

  // Check that the first line is only `---` (with optional trailing whitespace)
  const firstLine = prompt.slice(0, firstNewline).trim();
  if (firstLine !== '---') return undefined;

  // Find the closing `---` on its own line
  const rest = prompt.slice(firstNewline + 1);
  const lines = rest.split('\n');
  let closingIndex = -1;
  let charCount = 0;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      closingIndex = i;
      break;
    }
    charCount += lines[i]!.length + 1; // +1 for the newline
  }

  if (closingIndex === -1) return undefined;

  // Return the content between the two `---` lines
  return lines.slice(0, closingIndex).join('\n');
}

/**
 * Parse `read_repos` from YAML frontmatter content.
 *
 * Supports the common YAML list format:
 * ```
 * read_repos:
 *   - owner/repo
 *   - owner/other-repo
 * ```
 *
 * Also supports inline flow syntax:
 * ```
 * read_repos: [owner/repo, owner/other-repo]
 * ```
 *
 * This is a minimal YAML subset parser — it does NOT handle the full YAML spec.
 * Only the `read_repos` key is extracted; other keys are ignored.
 */
export function parseReadReposFromFrontmatter(frontmatter: string): ReadReposParseResult {
  const lines = frontmatter.split('\n');
  const repos: string[] = [];
  const invalid: string[] = [];

  let inReadRepos = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Check for the `read_repos:` key
    if (/^read_repos\s*:/.test(line)) {
      inReadRepos = true;

      // Check for inline flow syntax: read_repos: [owner/repo, owner/other]
      const inlineMatch = line.match(/^read_repos\s*:\s*\[([^\]]*)\]\s*$/);
      if (inlineMatch !== null) {
        const items = inlineMatch[1]!.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        for (const item of items) {
          if (isValidRepoString(item)) {
            repos.push(item);
          } else {
            invalid.push(item);
          }
        }
        inReadRepos = false;
        continue;
      }

      // Check for a single value on the same line: read_repos: owner/repo
      const singleValue = line.replace(/^read_repos\s*:\s*/, '').trim();
      if (singleValue.length > 0 && !singleValue.startsWith('-') && !singleValue.startsWith('[')) {
        if (isValidRepoString(singleValue)) {
          repos.push(singleValue);
        } else {
          invalid.push(singleValue);
        }
        inReadRepos = false;
        continue;
      }

      continue;
    }

    // If we're inside the read_repos block, look for list items
    if (inReadRepos) {
      // A line that is not indented or is a new key ends the block
      if (line.trim().length === 0) continue; // blank lines are ok inside the block
      if (/^\S/.test(line)) {
        // New top-level key — end of read_repos block
        inReadRepos = false;
        continue;
      }

      // List item: `  - owner/repo`
      const itemMatch = line.match(/^\s+-\s+(.+)$/);
      if (itemMatch !== null) {
        const value = itemMatch[1]!.trim();
        if (isValidRepoString(value)) {
          repos.push(value);
        } else {
          invalid.push(value);
        }
      }
      // Non-list-item indented lines (e.g., comments) are ignored
    }
  }

  return { repos, invalid };
}

/**
 * Parse `read_repos` from a prompt string.
 *
 * Extracts YAML frontmatter (if present) and parses `read_repos` from it.
 * Returns an empty result if no frontmatter or no `read_repos` key is found.
 */
export function parseReadReposFromPrompt(prompt: string): ReadReposParseResult {
  const frontmatter = extractFrontmatter(prompt);
  if (frontmatter === undefined) {
    return { repos: [], invalid: [] };
  }
  return parseReadReposFromFrontmatter(frontmatter);
}

/**
 * Resolve the final `read_repos` list for a session.
 *
 * Priority:
 * 1. Explicit `readRepos` parameter (if provided and non-empty, used as-is)
 * 2. Parsed from prompt YAML frontmatter
 *
 * All entries are validated as `owner/repo` format. Invalid entries are
 * filtered out (logged by the caller).
 *
 * Returns the validated repos array and any invalid entries for diagnostic logging.
 */
export function resolveReadRepos(
  prompt: string,
  explicitReadRepos?: string[],
): ReadReposParseResult {
  // Explicit parameter takes priority
  if (explicitReadRepos !== undefined && explicitReadRepos.length > 0) {
    const repos: string[] = [];
    const invalid: string[] = [];
    for (const repo of explicitReadRepos) {
      if (isValidRepoString(repo)) {
        repos.push(repo);
      } else {
        invalid.push(repo);
      }
    }
    return { repos, invalid };
  }

  // Fall back to prompt frontmatter parsing
  return parseReadReposFromPrompt(prompt);
}

export interface SessionHandle {
  sessionId: string;
  repo?: string | undefined;
  paths: SessionPaths;
  acp: ACPClient;
  eventQueue: EventQueue;
  turnQueue: TurnQueue;
  kiroPid: number;
  /** Project name this session is bound to for write operations. */
  boundProject?: string | undefined;
  /** Repos in the bound project (write-authorized). */
  boundProjectRepos?: string[] | undefined;
}

/** Thrown by completeSession when one or more registered PRs are still open on GitHub. */
export class OpenPRsError extends Error {
  openPRs: Array<{ repo: string; pr_number: number }>;
  constructor(openPRs: Array<{ repo: string; pr_number: number }>) {
    super(
      `Cannot complete session: ${openPRs.length} registered PR(s) still open: ` +
        openPRs.map((p) => `${p.repo}#${p.pr_number}`).join(', '),
    );
    this.name = 'OpenPRsError';
    this.openPRs = openPRs;
  }
}

export interface MergePRResult {
  sha: string;
  message: string;
}

/**
 * Per-session mutable state: timers and flags that track in-flight lifecycle.
 * Consolidates what was previously 4 parallel Maps/Set into a single record
 * per session, reducing the risk of one cleanup path missing a map.
 */
export interface SessionState {
  /** Turn-end close timer state (C1), created on first use. */
  turnEndClose?: TurnEndCloseTimerState;
  /** Handle of the armed turn-end close timer (C1). */
  turnEndCloseTimer?: ReturnType<typeof setTimeout> | undefined;
  /** Inactivity timer — reset on every agent notification. */
  inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  /** Absolute max-lifetime timer — hard cap regardless of activity. */
  lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Grace-period timer — set when auto-completion fires. */
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set when the complete_session MCP call is received. */
  completionFlag: boolean;
  /**
   * Set while completeSession or the inactivity watchdog is awaiting verify().
   * handleVerifiedMerged is a no-op while this is set, so the verifier's merge
   * callback cannot re-enter completeSession from inside its own verify.
   */
  completing: boolean;
  /**
   * Incremented by every arm and every cancel of the close timer, and by a real agent event
   * or prompt enqueue that cancels it. A fire handler that awaits verify compares it with the
   * value it recorded at fire time to notice an event that arrived meanwhile (C1 row 18).
   */
  closeTimerGeneration: number;
  /** Resend probe of the injected prompt being watched (papercuts W1 task 10.1), if any. */
  resendProbe?: ResendProbeState | undefined;
  /** First-period timer of the resend probe. */
  resendProbeTimer?: ReturnType<typeof setTimeout> | undefined;
}

/** The resend probe of one injected router or webhook prompt (C3, requirement 3.1). */
export interface ResendProbeState {
  /** Identifier of the monitored prompt. Injected prompts carry no id, so the probe makes one. */
  promptId: string;
  /** The exact prompt text a resend would deliver. */
  originalPrompt: string;
  /** When a real agent event last arrived for this prompt (ms since the epoch). */
  lastEventAt: number;
  /** Whether the probe is currently running. */
  isActive: boolean;
  /** Whether the single resend has been enqueued (the probe is in its second quiet period). */
  resent: boolean;
  /** Whether the enqueued resend has been delivered to the agent. */
  resendDelivered: boolean;
}

/**
 * End a session as `blocked` (papercuts W2 design C2). A narrow interface, not a member of
 * SessionManager: a required member there would break every typed SessionManager test double.
 */
export interface SessionBlocker {
  blockSession(sessionId: string, blocked: BlockedMeta): Promise<void>;
}

export interface SessionManager {
  createSession(originalPrompt: string, repo?: string, readRepos?: string[], item?: string): Promise<SessionHandle>;
  hasActiveSessionForRepo(repo: string): boolean;
  injectPrompt(sessionId: string, prompt: string, source: PromptSource): Promise<void>;
  registerPR(sessionId: string, repo: string, prNumber: number): Promise<void>;
  mergePR(sessionId: string, repo: string, prNumber: number): Promise<MergePRResult>;
  completeSession(sessionId: string, reason: string): Promise<void>;
  terminateSession(sessionId: string, reason?: 'terminated_cli' | 'terminated_web' | 'killed_by_operator', actor?: string): Promise<void>;
  getActiveSession(sessionId: string): SessionHandle | null;
  /**
   * Called by the verifier after it writes `termination_reason: merged`.
   * Completes the still-registered session, as if `complete_session` had been
   * called. No-op when the session is unregistered or a verify it started is
   * still in flight (`completing`). Errors are logged, never thrown.
   */
  handleVerifiedMerged(sessionId: string): void;
  resumeSessions(): Promise<{ resumed: number; terminated: number }>;
  /**
   * Abort every session whose createSession has not settled (Requirements 8.3,
   * 8.4): kill its client, end it as `shutdown`, and reject its createSession.
   * Resolves at once when nothing is starting. Never throws.
   */
  abortStartingSessions(): Promise<void>;
  shutdown(): Promise<void>;

  // --- Agent process isolation (FR-4) ---
  /** Store the per-session capability token presented on the agent socket. */
  setCapToken(sessionId: string, token: string): void;
  /** Constant-time cap-token validation. Empty tokens are rejected. */
  validateCapToken(sessionId: string, token: string): boolean;
  /** The bound repo for a session, or undefined. */
  getSessionRepo(sessionId: string): string | undefined;
  /** The read-scoped repos for a session (never undefined — empty when none). */
  getSessionReadRepos(sessionId: string): string[];
  /** The recorded worktree path for a session, or undefined. */
  getWorktreePath(sessionId: string): string | undefined;
  /** Count of currently-active sessions launched under useWorkerUid (pkill guard). */
  getActiveWorkerSessionCount(): number;
}

/** Default session timeout configuration. */
const DEFAULT_SESSION_TIMEOUT: SessionTimeoutConfig = {
  inactivityMinutes: 5,
  maxLifetimeMinutes: 120,
  gracePeriodAfterMergeSeconds: 60,
};

/** Default deadline (ms) for the verify() call inside the inactivity watchdog. */
export const DEFAULT_VERIFY_DEADLINE_MS = 30_000;

// ---------------------------------------------------------------------------
// Agent process isolation — pure guards (FR-4.6 / FR-4.7)
// ---------------------------------------------------------------------------

/** Minimal shape of an active session for the concurrent-project guard. */
export interface ActiveSessionInfo {
  sessionId: string;
  repo?: string | undefined;
}

/**
 * Per-session agent-isolation parameters threaded from the session manager to
 * the acpSpawner lambda (which forwards them to the adapter's `spawn`).
 */
export interface IsolationSpawnInfo {
  useWorkerUid: boolean;
  capToken: string;
  agentSocketPath: string;
}

/**
 * Refuse concurrent sessions for a *different* project when `useWorkerUid` is
 * on (FR-4.6). All sessions share the `agentworker` uid, so one agent could
 * read another's cap token from `/proc`; cross-project concurrency is the
 * attack surface closed here. No-op when `useWorkerUid` is false or `newRepo`
 * is undefined. Throws (does not return) on conflict. The `force` flag on
 * CLI `new_session` must NOT bypass this check — it is enforced in
 * `createSession`, below the force check.
 */
export function checkConcurrentProjectConflict(
  newRepo: string | undefined,
  activeSessions: ActiveSessionInfo[],
  useWorkerUid: boolean,
): void {
  if (useWorkerUid !== true || newRepo === undefined) return;
  const lower = newRepo.toLowerCase();
  const conflict = activeSessions.find(
    (s) => s.repo !== undefined && s.repo.toLowerCase() !== lower,
  );
  if (conflict !== undefined) {
    throw new Error(
      `Cannot spawn concurrent sessions for different projects in useWorkerUid mode — stop ${conflict.sessionId} first`,
    );
  }
}

/**
 * The pkill guard decision (FR-4.7): reap stray `agentworker` processes only
 * when NO worker sessions remain active. FR-4.6 permits concurrent
 * same-project sessions, so a blanket uid kill while siblings run would
 * SIGKILL their kiro processes.
 */
export function shouldReapWorkerProcesses(remainingWorkerSessions: number): boolean {
  return remainingWorkerSessions <= 0;
}

// ---------------------------------------------------------------------------
// Session Registry — in-memory Map<sessionId, SessionHandle>
// ---------------------------------------------------------------------------

interface SessionRegistry {
  add(handle: SessionHandle): void;
  remove(sessionId: string): void;
  get(sessionId: string): SessionHandle | undefined;
  has(sessionId: string): boolean;
  list(): SessionHandle[];
}

function createSessionRegistry(): SessionRegistry {
  const sessions = new Map<string, SessionHandle>();

  return {
    add(handle: SessionHandle): void {
      sessions.set(handle.sessionId, handle);
    },
    remove(sessionId: string): void {
      sessions.delete(sessionId);
    },
    get(sessionId: string): SessionHandle | undefined {
      return sessions.get(sessionId);
    },
    has(sessionId: string): boolean {
      return sessions.has(sessionId);
    },
    list(): SessionHandle[] {
      return [...sessions.values()];
    },
  };
}

// ---------------------------------------------------------------------------
// Notification → StreamEntry translation
// ---------------------------------------------------------------------------

/** Minutes after a turn ends without a report before the close timer fires, when unconfigured. */
export const TURN_END_CLOSE_DEFAULT_MINUTES = 6;

/** Minutes the close timer waits when the final message matches TURN_END_WAIT_MESSAGE_REGEX. */
export const TURN_END_CLOSE_WAIT_MINUTES = 45;

/** Final messages that say work continues elsewhere: the close waits the longer period (C1). */
export const TURN_END_WAIT_MESSAGE_REGEX =
  /background|when it finishes|once it finishes|still running|waiting (for|on)|will (run|check|continue|resume)|in progress|after (it|the build|ci)/i;

/** `sessionTimeout.turnEndCloseMinutes` value that disables the close timer (C1). */
export const TURN_END_CLOSE_DISABLED = 0;

/**
 * Consecutive fire-time re-arms the close timer allows after `verify` reports `github_error`
 * before the inactivity timer resumes instead (papercuts W1 task 7.1, requirement 1.13).
 */
export const TURN_END_GITHUB_ERROR_MAX_RETRIES = 3;

/**
 * Time without a real agent event after an injected router or webhook prompt is delivered,
 * before the resend probe triggers (papercuts W1 requirement 3.1, PROMPT_RESEND_TIMEOUT_MINUTES).
 */
export const PROMPT_RESEND_TIMEOUT_MINUTES = 5;

/** Stream event written when the resend probe resends a silent injected prompt (papercuts W1 task 12.1). */
export const STREAM_EVENT_PROMPT_RESENT = 'prompt_resent';

/** Stream event written when the resend probe gives up on a prompt (papercuts W1 task 12.1). */
export const STREAM_EVENT_PROMPT_DROPPED = 'prompt_dropped';

/** Message prefix of the `completeSession` rejection for a `github_error` verify (papercuts W1 task 7.1). */
const GITHUB_VERIFICATION_FAILED_PREFIX = 'GitHub verification failed: ';

/** Final messages that say the agent hit a usage limit: the session is never closed on them (C1). */
export const TURN_END_LIMIT_MESSAGE_REGEX = /hit your .{0,20}limit|usage limit|rate.?limit/i;

/** Longest detail kept from the final message in a turn-end close's termination reason (C1). */
export const TURN_END_CLOSE_MAX_LINE_LENGTH = 160;

/** Prefix of the termination reason a turn-end close passes to completeSession (C1). */
export const AGENT_END_REASON_TURN_END = 'ended_without_report';

/**
 * The termination reason a fired close timer passes to completeSession: the prefix, then ": ",
 * then the first non-empty line of the final message, trimmed and cut to
 * TURN_END_CLOSE_MAX_LINE_LENGTH characters, or "(empty)" when no line is non-empty (requirement 1.9).
 * Characters are counted by code point, so a cut never splits a surrogate pair.
 */
export function turnEndCloseReason(finalMessage: string): string {
  const line = finalMessage
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  const detail =
    line === undefined ? '(empty)' : [...line].slice(0, TURN_END_CLOSE_MAX_LINE_LENGTH).join('');
  return `${AGENT_END_REASON_TURN_END}: ${detail}`;
}

/**
 * Whether a PR's check runs are all green (papercuts W1 task 13.2, Requirement 4.1). Every check
 * must have concluded `success` or `skipped`. Zero checks, a `null` conclusion, or any other
 * conclusion (cancelled, timed out, action required, stale, failure) is not green.
 */
export function isChecksGreen(checkRuns: CheckRunSummary[]): boolean {
  if (checkRuns.length === 0) return false;
  return checkRuns.every((cr) => cr.conclusion === 'success' || cr.conclusion === 'skipped');
}

/**
 * Whether one registered PR is in `Green_PR_State` (papercuts W1 task 13.2, Requirement 4.1, 4.8).
 * The PR must be open with a non-null head sha and green checks. A malformed `repo`, a missing
 * client, or a thrown GitHub call is not green and is logged.
 */
async function isPRGreen(
  pr: SessionMeta['prs'][number],
  github: GitHubClient | undefined,
  log: Logger,
): Promise<boolean> {
  const slash = pr.repo.indexOf('/');
  if (slash < 1 || slash === pr.repo.length - 1) {
    log.warn('Green-PR check: malformed repo, treating PR as not green', { repo: pr.repo, pr_number: pr.pr_number });
    return false;
  }
  if (github === undefined) {
    log.warn('Green-PR check: no GitHub client, treating PR as not green', { repo: pr.repo, pr_number: pr.pr_number });
    return false;
  }
  const owner = pr.repo.slice(0, slash);
  const name = pr.repo.slice(slash + 1);
  try {
    const pull = await github.getPullState(owner, name, pr.pr_number);
    if (pull.state !== 'open' || pull.headSha === null) return false;
    const checkRuns = await github.getCheckRunsForRef(owner, name, pull.headSha);
    return isChecksGreen(checkRuns);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Green-PR check: GitHub error, treating PR as not green', {
      repo: pr.repo,
      pr_number: pr.pr_number,
      error: msg,
    });
    return false;
  }
}

/** Prompt injected at the inactivity fire when every registered PR is green (papercuts W1 task 14.1). */
export const GREEN_PR_PROMPT_TEXT = 'PR checks are green. Tick the ROADMAP item and merge.';

/**
 * Whether a session is in green state (papercuts W1 tasks 13.1 and 13.2, Requirement 4.1, 4.4).
 * True only when `green_pr_injected` is unset, at least one PR has no `merged_at`, and every such
 * PR is in `Green_PR_State`. PRs with `merged_at` are skipped, so an all-merged session is not
 * green. Stops at the first PR that is not green. Takes its dependencies as parameters so it can
 * be tested without a session manager.
 */
export async function isSessionGreen(
  meta: Pick<SessionMeta, 'prs' | 'green_pr_injected'>,
  github: GitHubClient | undefined,
  log: Logger,
): Promise<boolean> {
  if (meta.green_pr_injected === true) return false;
  const unmerged = meta.prs.filter((pr) => pr.merged_at === undefined);
  if (unmerged.length === 0) return false;
  for (const pr of unmerged) {
    if (!(await isPRGreen(pr, github, log))) return false;
  }
  return true;
}

/** Per-session state of the turn-end close timer (C1). */
export interface TurnEndCloseTimerState {
  /** When the timer was last armed (ms since the epoch). */
  startedAt: number;
  /** Agent message text since the last tool call or prompt delivery, chunks joined in order. */
  finalMessage: string;
  /** Whether the timer is currently armed. */
  isActive: boolean;
  /** When the armed timer fires (ms since the epoch). */
  scheduledFiresAt: number;
  /** A quota meter reported `exceeded` after the last agent message: no arming (cleared by a message). */
  quotaExceeded: boolean;
  /**
   * Whether the session has a registered PR without `merged_at`. Unfilled (undefined) until the
   * first Turn_End or agent message reads meta.json; never defaulted to "no open PR".
   */
  hasOpenPR?: boolean;
  /**
   * Consecutive fire-time re-arms after `github_error`. Reset when a real agent event cancels the
   * timer or when `verify` returns any other result (papercuts W1 task 7.1, requirement 1.16).
   */
  githubErrorRetries: number;
}

/** The notification categories the turn-end, resend and quiet-time logic depend on (C1). */
export type NotificationCategory = 'agent_message' | 'tool_call' | 'agent_activity' | 'usage';

export interface NotificationClassification {
  readonly category: NotificationCategory;
  /** Agent message text (agent_message only). */
  readonly text?: string;
  /** True when a quota/status_update meter reports `exceeded` (usage only). */
  readonly quotaExceeded?: boolean;
}

const TOOL_CALL_TYPES: ReadonlySet<string> = new Set(['tool_call', 'mcp_call', 'tool_result', 'tool_call_update']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function hasExceededMeter(params: Record<string, unknown>): boolean {
  const pools = params['pools'];
  if (!Array.isArray(pools)) return false;
  return pools.some((pool: unknown) => {
    const meters = asRecord(pool)?.['meters'];
    return Array.isArray(meters) && meters.some((meter: unknown) => asRecord(meter)?.['status'] === 'exceeded');
  });
}

/**
 * Pure classifier: maps one ACP notification to a category (design C1 table).
 * Unlisted notifications default to agent activity, so a live turn is never
 * treated as quiet because its shape is unknown.
 */
export function classifyNotification(notification: ACPNotification): NotificationClassification {
  const params = asRecord(notification.params);

  if (notification.method === 'session/update') {
    const update = asRecord(params?.['update']);
    const kind = update?.['sessionUpdate'];
    if (kind === 'agent_message_chunk') {
      const text = asRecord(update?.['content'])?.['text'];
      return { category: 'agent_message', text: typeof text === 'string' ? text : '' };
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      return { category: 'tool_call' };
    }
    // agent_thought_chunk and any unknown session/update kind
    return { category: 'agent_activity' };
  }

  const type = typeof params?.['type'] === 'string' ? params['type'] : undefined;

  if (notification.method === 'quota/status_update' || type === 'quota/status_update') {
    return { category: 'usage', quotaExceeded: params !== undefined && hasExceededMeter(params) };
  }
  if (notification.method === '_kiro.dev/metadata' || type === '_kiro.dev/metadata') {
    return { category: 'usage' };
  }
  if (type === 'agent_message') {
    const content = params?.['content'];
    return { category: 'agent_message', text: typeof content === 'string' ? content : '' };
  }
  if (type !== undefined && TOOL_CALL_TYPES.has(type)) {
    return { category: 'tool_call' };
  }
  // session/request_permission, other _kiro.dev/* and anything unlisted
  return { category: 'agent_activity' };
}

function translateNotification(notification: ACPNotification): StreamEntry {
  const params = notification.params as Record<string, unknown> | undefined;
  const type = (params?.['type'] as string | undefined) ?? notification.method;

  const entry: StreamEntry = {
    ts: new Date().toISOString(),
    source: 'agent',
    type,
  };

  // Copy additional params fields into the entry
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (key !== 'type') {
        entry[key] = value;
      }
    }
  }

  return entry;
}

// ---------------------------------------------------------------------------
// createSessionManager
// ---------------------------------------------------------------------------

/** A session whose createSession has not settled yet (papercuts W4 C8). */
interface StartingSession {
  repo: string | undefined;
  acp: ACPClient;
  /** Set by abortStartingSessions (task 10.1) before it kills the client. */
  aborted?: boolean;
}

export function createSessionManager(deps: {
  db: Database;
  sessionFiles: SessionFiles;
  acpSpawner: (sessionId: string, repo?: string, isolation?: IsolationSpawnInfo, adapterName?: string) => ACPClient;
  /** Name of the adapter that will spawn a session for this repo (written to meta.adapter). */
  adapterNameFor?: (repo: string | undefined) => string;
  log: Logger;
  sessionTimeout?: SessionTimeoutConfig;
  /** Seconds to wait for busy sessions during shutdown (default 60). */
  shutdownDrainSeconds?: number;
  /**
   * GitHub client used by mergePR. Open-PR validation in completeSession
   * is delegated to `verify` when wired. Optional — when omitted, mergePR
   * throws.
   */
  github?: GitHubClient;
  /**
   * Verification fn that determines a session's true terminal state from
   * GitHub. When wired, completeSession defers to it instead of trusting
   * the agent-provided reason for PR-bearing sessions. Optional — when
   * omitted, completeSession falls back to writing the agent's reason
   * directly (preserves prior behavior for tests that don't exercise
   * verification).
   */
  verify?: VerifySessionFn;
  /** Best-effort callback fired after a session reaches terminal state. */
  onSessionEnd?: (sessionId: string) => void;
  /** Best-effort callback fired when a session leaves the registry (after process is killed). */
  onSessionEnded?: (sessionId: string, repo: string | undefined, reason: string) => void;
  /** Optional worktree manager for isolated per-session working directories. */
  worktreeManager?: WorktreeManager;
  /**
   * Agent-runs directory that build-output cleanup is confined to (continuous-mode-papercuts-w3
   * task 5.1). Optional so existing call sites compile; the daemon always passes it, and without
   * it the cleanup is skipped.
   */
  agentRunsDir?: string;
  /** Removal function for build outputs; defaults to cleanBuildOutputs. Test seam. */
  buildCleanup?: (deps: BuildCleanupDeps) => Promise<string[]>;
  /** Optional Token_Store for project-scoped credential resolution. */
  tokenStore?: TokenStore;
  /** Credential delivery mode. Default: 'env'. */
  credentialMode?: 'env' | 'mcp';
  /** Optional session reaper for automatic disk reclamation. */
  reaper?: Reaper;
  /** Milliseconds to wait for verify() before treating as timed-out (default 30_000). */
  verifyDeadlineMs?: number;
  /** Unix socket path the per-session MCP server uses to reach the daemon. */
  daemonSocket?: string;
  /**
   * Resolved command/args/path for launching the per-session MCP server.
   * When present together with `daemonSocket`, each session forwards an MCP
   * server entry via ACP `session/new` / `session/load`. When either is
   * absent, sessions run without MCP tools (pre-feature behavior).
   */
  mcpServerCommand?: { command: string; args: string[]; serverPath: string };
  /** Extra env variables to forward to the MCP server (e.g. GITHUB_API_BASE_URL). */
  extraEnv?: Array<{ name: string; value: string }>;
  /**
   * Agent process isolation (FR-4.6/FR-4.7). When true, createSession and
   * resumeSessions refuse concurrent cross-project sessions, and the last
   * worker session's cleanup reaps stray `agentworker` processes.
   */
  useWorkerUid?: boolean;
  /**
   * Agent-only socket path forwarded to the per-session MCP server env
   * (AGENT_ROUTER_AGENT_SOCK) and to the adapter when useWorkerUid is on.
   */
  agentSocketPath?: string;
  /**
   * Optional callback fired after a session is created and ACP is initialized.
   * The daemon uses this to install adapter hooks (e.g. KiroAdapter writes
   * ~/.kiro/agents/agent-router.json). Best-effort: errors are logged and swallowed
   * so a hook installation failure never prevents a session from starting.
   */
  installHooksForSession?: (sessionId: string) => Promise<void>;
}): SessionManager & SessionBlocker {
  const { db, sessionFiles, acpSpawner, adapterNameFor, log } = deps;
  const github = deps.github;
  const verify = deps.verify;
  const onSessionEnd = deps.onSessionEnd;
  const onSessionEnded = deps.onSessionEnded;
  const worktreeManager = deps.worktreeManager;
  const agentRunsDir = deps.agentRunsDir;
  const buildCleanup = deps.buildCleanup ?? cleanBuildOutputs;
  /** In-flight build-output removal per clone path: at most one per clone (task 5.1). */
  const buildCleanups = new Map<string, Promise<void>>();
  const tokenStore = deps.tokenStore;
  const credentialMode = deps.credentialMode ?? 'env';
  const reaper = deps.reaper;
  const verifyDeadlineMs = deps.verifyDeadlineMs ?? DEFAULT_VERIFY_DEADLINE_MS;
  const daemonSocket = deps.daemonSocket;
  const mcpServerCommand = deps.mcpServerCommand;
  const extraEnv = deps.extraEnv;
  const useWorkerUid = deps.useWorkerUid ?? false;

  /**
   * Green-PR state of a session (papercuts W1 task 13.1, Requirement 4.4). Reads meta.json at call
   * time, so the persisted `green_pr_injected` flag holds across a daemon restart. Called only by
   * tryGreenPRBypass, at the inactivity fire (papercuts W1 task 14.1).
   */
  async function checkGreenPRs(sessionId: string): Promise<boolean> {
    let meta: SessionMeta;
    try {
      meta = sessionFiles.readMeta(sessionId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Green-PR check: could not read session meta, treating as not green', { sessionId, error: msg });
      return false;
    }
    return isSessionGreen(meta, github, log);
  }
  const agentSocketPath = deps.agentSocketPath;
  const installHooksForSession = deps.installHooksForSession;
  const timeout = deps.sessionTimeout ?? DEFAULT_SESSION_TIMEOUT;
  const shutdownDrainSeconds = deps.shutdownDrainSeconds ?? 60;
  const inactivityMs = timeout.inactivityMinutes * 60 * 1000;
  const maxLifetimeMs = timeout.maxLifetimeMinutes * 60 * 1000;
  const gracePeriodMs = timeout.gracePeriodAfterMergeSeconds * 1000;
  const turnEndCloseMinutes = timeout.turnEndCloseMinutes ?? TURN_END_CLOSE_DEFAULT_MINUTES;
  const registry = createSessionRegistry();
  // Sessions whose createSession has not settled: counted by hasActiveSessionForRepo.
  const startingSessions = new Map<string, StartingSession>();

  /**
   * Fire the `onSessionEnded` callback just before removing from the registry.
   * Never throws — logs and swallows any error from the callback.
   */
  function fireOnSessionEnded(sessionId: string, repo: string | undefined, reason: string): void {
    if (onSessionEnded === undefined) return;
    try {
      onSessionEnded(sessionId, repo, reason);
    } catch (e: unknown) {
      log.error('onSessionEnded callback threw', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Log MCP wiring state once at construction (active vs degraded).
  const mcpWiringActive = daemonSocket !== undefined && mcpServerCommand !== undefined;
  log.info('MCP session wiring', {
    active: mcpWiringActive,
    reason: mcpWiringActive
      ? 'daemonSocket and mcpServerCommand present'
      : 'daemonSocket or mcpServerCommand absent — sessions run without MCP tools',
  });

  /**
   * Build the per-session MCP server entry wrapped in the ACP array form
   * (`[entry]`), or `undefined` when wiring is not configured. Threaded into
   * `acp.newSessionWithPrompt` and `acp.loadSession`.
   */
  function mcpServersForSession(sessionId: string, capToken: string): McpServerEntry[] | undefined {
    if (daemonSocket === undefined || mcpServerCommand === undefined) return undefined;
    // Thread the agent socket (shared) + per-session cap token into the MCP
    // server env so the per-session MCP relay can authenticate to the agent
    // socket (agent process isolation, FR-4.5).
    const isolationEnv: Array<{ name: string; value: string }> = [];
    if (agentSocketPath !== undefined) {
      isolationEnv.push({ name: 'AGENT_ROUTER_AGENT_SOCK', value: agentSocketPath });
    }
    if (capToken.length > 0) {
      isolationEnv.push({ name: 'AGENT_ROUTER_CAP_TOKEN', value: capToken });
    }
    const mergedExtraEnv = [...(extraEnv ?? []), ...isolationEnv];
    const entry = buildMcpServerEntry(
      sessionId,
      daemonSocket,
      mcpServerCommand.serverPath,
      mcpServerCommand.command,
      mcpServerCommand.args,
      mergedExtraEnv,
    );
    return entry ? [entry] : undefined;
  }

  // Per-session mutable state consolidated into a single Map.
  // Replaces the prior 4 parallel Maps/Set (inactivityTimers, lifetimeTimers,
  // graceTimers, completionFlags).
  const sessionStates = new Map<string, SessionState>();

  // --- Agent process isolation (FR-4) state ---
  // Per-session capability token for the agent socket.
  const capTokens = new Map<string, string>();
  // Session ids currently running under useWorkerUid (for the pkill guard).
  const workerSessions = new Set<string>();

  /**
   * Refuse concurrent sessions for a *different* project when useWorkerUid is
   * on (FR-4.6). Delegates to the exported pure guard against the live
   * registry. The `force` flag must not bypass this.
   */
  function guardConcurrentProjectConflict(newRepo: string | undefined): void {
    checkConcurrentProjectConflict(
      newRepo,
      registry.list().map((h) => ({ sessionId: h.sessionId, repo: h.repo })),
      useWorkerUid,
    );
  }

  /**
   * Reap stray `agentworker` processes after the LAST active worker session
   * ends (FR-4.7). The guard is load-bearing: FR-4.6 permits concurrent
   * same-project sessions, and a blanket uid kill would SIGKILL siblings.
   * Called only after the ending session has left the worker set.
   */
  function maybeReapWorkerProcesses(): void {
    if (useWorkerUid !== true) return;
    if (!shouldReapWorkerProcesses(workerSessions.size)) return; // siblings active — never kill
    execFileAsync('/usr/bin/sudo', ['-n', '/usr/bin/pkill', '-KILL', '-u', 'agentworker']).catch(
      () => {
        // non-zero exit is expected when there are no processes to kill
      },
    );
  }

  /**
   * Tear down per-session isolation state on any terminal transition: forget
   * the cap token, drop worker-session membership, then (if this was the last
   * worker session) reap stray `agentworker` processes. Idempotent.
   */
  function cleanupIsolationState(sessionId: string): void {
    capTokens.delete(sessionId);
    if (workerSessions.delete(sessionId)) {
      maybeReapWorkerProcesses();
    }
  }


  /** Get or create a SessionState entry for the given session. */
  function getOrCreateState(sessionId: string): SessionState {
    let state = sessionStates.get(sessionId);
    if (state === undefined) {
      state = {
        inactivityTimer: undefined,
        lifetimeTimer: undefined,
        graceTimer: undefined,
        completionFlag: false,
        completing: false,
        closeTimerGeneration: 0,
      };
      sessionStates.set(sessionId, state);
    }
    return state;
  }

  /**
   * Set or clear the `completing` flag. Clearing never creates state, so a
   * verify that settles after the session was torn down cannot leak an entry.
   */
  function setCompleting(sessionId: string, value: boolean): void {
    const state = value ? getOrCreateState(sessionId) : sessionStates.get(sessionId);
    if (state !== undefined) state.completing = value;
  }

  /** Clear pending wakes for all PRs registered to a session. */
  function clearPendingWakesForSession(sessionId: string): void {
    try {
      const meta = sessionFiles.readMeta(sessionId);
      for (const pr of meta.prs) {
        db.clearPendingWake(pr.repo, pr.pr_number);
      }
    } catch {
      // Best effort — meta may not be readable
    }
  }

  /** Remove the worktree for a session. Best-effort. */
  function removeSessionWorktree(sessionId: string): void {
    if (worktreeManager === undefined) return;
    try {
      const meta = sessionFiles.readMeta(sessionId);
      if (meta.repo !== undefined) {
        worktreeManager.removeWorktree(meta.repo, sessionId);
      }
    } catch {
      // Best effort — meta may not be readable
    }
  }

  /**
   * Start the build-output cleanup of a session's clone (continuous-mode-papercuts-w3 C3).
   * Fire-and-forget: the caller never awaits the removal, and this function never throws. Call it
   * as the last step of an end path, after the agent process is dead. `ending: true` says the
   * session is ending, so the cleanup runs even when the terminal meta write failed (a full disk
   * leaves the meta `active`).
   */
  function cleanSessionBuildOutputs(sessionId: string, opts?: { ending?: boolean }): void {
    if (agentRunsDir === undefined) return;
    let worktreePath: string | undefined;
    let status: string | undefined;
    try {
      const meta = sessionFiles.readMeta(sessionId);
      worktreePath = meta.worktree_path;
      status = meta.status;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('build cleanup skipped: session meta unreadable', { sessionId, error: msg });
      return;
    }
    if (worktreePath === undefined || worktreePath === '') return;
    if (opts?.ending !== true && status === 'active') return;
    const clonePath = worktreePath;
    if (buildCleanups.has(clonePath)) {
      log.debug('build cleanup already in flight for clone', { sessionId, worktreePath: clonePath });
      return;
    }
    // Deferred by one microtask so a synchronous throw from a test double becomes a logged rejection.
    const removal: Promise<void> = Promise.resolve()
      .then(() => buildCleanup({ worktreePath: clonePath, agentRunsDir, log }))
      .then(
        () => undefined,
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('build cleanup failed', { sessionId, worktreePath: clonePath, error: msg });
        },
      )
      .finally(() => {
        buildCleanups.delete(clonePath);
      });
    buildCleanups.set(clonePath, removal);
  }

  /** Max daemon-restart resumes for a shutdown-marked session before it is abandoned. */
  const MAX_RESTART_RESUMES = 2;

  /** Prompt injected after a successful resume of a shutdown-marked session. */
  const ROUTER_RESUME_PROMPT =
    'The daemon restarted while you were working. Check `git status` in your worktree and continue the current item.';

  /** End a session that cannot be resumed on startup as `abandoned/terminated_by_restart`. */
  function abandonOnRestart(sessionId: string): void {
    try {
      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'session_ended',
        reason: 'terminated_by_restart',
      });
      sessionFiles.updateMeta(sessionId, {
        status: 'abandoned',
        completed_at: Math.floor(Date.now() / 1000),
        termination_reason: 'terminated_by_restart',
      });
      markTerminalAndNotifyReaper(sessionId);
    } catch {
      // Best effort
    }
    // Last step: the caller has already killed any client a failed resume spawned.
    cleanSessionBuildOutputs(sessionId, { ending: true });
  }

  /**
   * On a clean shutdown, a session with a kiro_session_id stays `active` and is
   * stamped with `shutdown_at` so resumeSessions() reloads it on the next start.
   * Returns false (caller falls back to abandoning) when the session is not
   * resumable or the stamp cannot be written.
   */
  function leaveResumableAtShutdown(handle: SessionHandle): boolean {
    const { sessionId } = handle;
    let meta: SessionMeta;
    try {
      meta = sessionFiles.readMeta(sessionId);
    } catch {
      return false;
    }
    if (meta.status !== 'active' || meta.kiro_session_id === undefined || meta.kiro_session_id === '') {
      return false;
    }
    try {
      sessionFiles.updateMeta(sessionId, { shutdown_at: Math.floor(Date.now() / 1000) });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Could not stamp shutdown_at; session will be abandoned', { sessionId, error: msg });
      return false;
    }
    return true;
  }

  /**
   * Drop a shutdown-resumable session from the live registry and kill its agent
   * process. Deliberately skips onSessionEnded, worktree removal, session_ended
   * and terminal meta: the session is expected to be reloaded on restart.
   */
  function detachResumableSession(handle: SessionHandle, promises: Promise<void>[]): void {
    const { sessionId } = handle;
    registry.remove(sessionId);
    cleanupIsolationState(sessionId);
    promises.push(
      handle.acp.kill().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('Failed to kill resumable session during shutdown', { sessionId, error: msg });
      }),
    );
    promises.push(handle.eventQueue.shutdown(5).catch(() => {}));
  }

  /** Set terminal_at on a session's meta and notify the reaper. */
  function markTerminalAndNotifyReaper(sessionId: string): void {
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      sessionFiles.updateMeta(sessionId, { terminal_at: nowSec });
    } catch {
      // Best effort — meta may already have been updated or session might be terminal
    }
    reaper?.onSessionTerminal(sessionId);
    // Agent process isolation (FR-4.7): forget cap token, drop worker-session
    // membership, and reap stray agentworker processes if this was the last one.
    cleanupIsolationState(sessionId);
  }

  /**
   * End a session whose start failed between acpSpawner returning and
   * registry.add (Requirement 8.5). Kills the client when there is one, then
   * writes the same failed-end records as a subprocess exit. Skipped entirely
   * when the starting entry is already marked aborted, which keeps
   * abortStartingSessions the only writer for that session. Never throws.
   */
  async function endFailedStart(sessionId: string, entry: StartingSession | undefined): Promise<void> {
    if (entry?.aborted === true) return;
    if (entry !== undefined) {
      try {
        await entry.acp.kill();
      } catch (err: unknown) {
        log.error('Failed to kill client after failed start', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'session_ended',
        reason: 'failed',
      });
      sessionFiles.updateMeta(sessionId, {
        status: 'failed',
        completed_at: Math.floor(Date.now() / 1000),
        termination_reason: 'failed',
      });
    } catch (err: unknown) {
      log.error('Failed to write failed-start meta', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      markTerminalAndNotifyReaper(sessionId);
      removeSessionWorktree(sessionId);
    } catch (err: unknown) {
      log.error('Failed to clean up after failed start', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Abort every starting session (Requirements 8.3, 8.4). Each entry is marked
   * aborted before its client is killed, so the createSession catch path skips
   * its writes and this function is the only writer for that session. Each
   * session then gets session_ended (reason `shutdown`) before its terminal
   * meta. Never throws.
   */
  async function abortStartingSessions(): Promise<void> {
    const entries = [...startingSessions.entries()];
    if (entries.length === 0) return;
    log.info('Aborting starting sessions', { count: entries.length });

    for (const [, entry] of entries) {
      entry.aborted = true;
    }

    await Promise.all(
      entries.map(async ([sessionId, entry]) => {
        try {
          await entry.acp.kill();
        } catch (err: unknown) {
          log.error('Failed to kill starting session client', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    for (const [sessionId] of entries) {
      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason: 'shutdown',
        });
        sessionFiles.updateMeta(sessionId, {
          status: 'abandoned',
          completed_at: Math.floor(Date.now() / 1000),
          termination_reason: 'shutdown',
        });
        markTerminalAndNotifyReaper(sessionId);
        removeSessionWorktree(sessionId);
      } catch (err: unknown) {
        log.error('Failed to end starting session at shutdown', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** Clear all timers for a session. */
  function clearSessionTimers(sessionId: string): void {
    const state = sessionStates.get(sessionId);
    if (state === undefined) return;

    if (state.inactivityTimer !== undefined) {
      clearTimeout(state.inactivityTimer);
      state.inactivityTimer = undefined;
    }
    if (state.turnEndCloseTimer !== undefined) {
      clearTimeout(state.turnEndCloseTimer);
      state.turnEndCloseTimer = undefined;
      if (state.turnEndClose !== undefined) state.turnEndClose.isActive = false;
    }
    if (state.lifetimeTimer !== undefined) {
      clearTimeout(state.lifetimeTimer);
      state.lifetimeTimer = undefined;
    }
    if (state.graceTimer !== undefined) {
      clearTimeout(state.graceTimer);
      state.graceTimer = undefined;
    }
    // Every end path clears the resend probe too (papercuts W1 task 11.1, requirement 3.10).
    stopResendProbe(sessionId);
  }

  /** Reset the inactivity timer for a session (called on every notification). */
  function resetInactivityTimer(sessionId: string, acp: ACPClient): void {
    const state = getOrCreateState(sessionId);

    // Suspended while a turn-end close timer is armed (design C1, timer precedence):
    // a usage or quota update must not re-create the timer and end the session first.
    if (state.turnEndCloseTimer !== undefined) return;
    // Suspended while a resend probe is armed too (papercuts W1 task 10.1, requirement 3.9).
    if (state.resendProbe?.isActive === true) return;
    // Suspended during the grace period after a terminal end (design C2): a short inactivity
    // timer would otherwise fire inside it and end the session a second time.
    if (state.graceTimer !== undefined) return;

    if (state.inactivityTimer !== undefined) {
      clearTimeout(state.inactivityTimer);
    }

    const timer = setTimeout(() => {
      state.inactivityTimer = undefined;
      if (!registry.has(sessionId)) return;

      // Run verification first. If the agent finished its work and just
      // went idle, the verifier may transition the session to
      // completed:merged instead of failed:timeout_inactivity.
      //
      // Wrap the async work in an IIFE — setTimeout callbacks can't be async
      // (return value is ignored, and we need clean error handling).
      void (async () => {
        let verifyResult: VerifyResult | null = null;
        if (verify !== undefined) {
          setCompleting(sessionId, true);
          try {
            const deadline = new Promise<'verify_timeout'>((resolve) =>
              setTimeout(() => resolve('verify_timeout'), verifyDeadlineMs),
            );
            const raceResult = await Promise.race([
              verify(sessionId).then((r) => ({ kind: 'result' as const, value: r })),
              deadline,
            ]);
            if (raceResult === 'verify_timeout') {
              log.warn('Inactivity-watchdog verify timed out', { sessionId, deadlineMs: verifyDeadlineMs });
              // Treat as verify-failed — session proceeds to inactivity termination
            } else {
              verifyResult = raceResult.value;
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error('Inactivity-watchdog verify threw', { sessionId, error: msg });
            // Fall through with verifyResult=null → treat as no verifier
          } finally {
            setCompleting(sessionId, false);
          }
        }

        // GitHub-outage protection: if verification couldn't talk to GitHub,
        // don't write a false timeout_inactivity — give the session another
        // inactivity window. The watchdog will fire again; if GitHub is back
        // up, verification will either find a terminal state or proceed to
        // the timeout-failed path naturally.
        if (verifyResult !== null && !verifyResult.verified && verifyResult.reason === 'github_error') {
          log.warn('Inactivity watchdog: GitHub error during verify, resetting watchdog', {
            sessionId,
            error: verifyResult.error,
          });
          const stillActiveHandle = registry.get(sessionId);
          if (stillActiveHandle !== undefined) {
            resetInactivityTimer(sessionId, stillActiveHandle.acp);
          }
          return;
        }

        // If verifier wrote a terminal state, do NOT also write timeout_inactivity.
        // Just proceed to kill the subprocess.
        const verifiedTerminal: 'merged' | 'closed_without_merge' | null =
          verifyResult !== null && verifyResult.verified ? verifyResult.termination_reason : null;

        // Green-PR bypass (papercuts W1 task 14.1): an all-green session is given another
        // inactivity window with the merge prompt instead of being timed out. Only reached when
        // the verifier did not already end the session.
        if (verifiedTerminal === null && (await tryGreenPRBypass(sessionId, acp))) return;

        log.warn('Session exceeded inactivity timeout, terminating', {
          sessionId,
          inactivityMinutes: timeout.inactivityMinutes,
          verified_as: verifiedTerminal ?? 'timeout',
        });

        endInactivityTimeout(sessionId, acp, verifiedTerminal);
      })();
    }, inactivityMs);

    state.inactivityTimer = timer;
  }

  /**
   * Green-PR bypass at the inactivity fire (papercuts W1 task 14.1, Requirement 4.2). When every
   * registered PR is green and the flag is unset, persists `green_pr_injected`, injects
   * GREEN_PR_PROMPT_TEXT as a router prompt without awaiting it, and restarts the inactivity timer
   * (returns true). Otherwise returns false and the caller terminates the session. If the
   * injection later rejects, the rejection is logged, and the session is timed out as if the
   * bypass had not triggered, unless it has already ended or the daemon is shutting down.
   */
  async function tryGreenPRBypass(sessionId: string, acp: ACPClient): Promise<boolean> {
    try {
      if (!(await checkGreenPRs(sessionId))) return false;
      // Persist before injecting so a restart cannot inject a second time (Requirement 4.4).
      sessionFiles.updateMeta(sessionId, { green_pr_injected: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Green-PR bypass: could not persist flag, terminating', { sessionId, error: msg });
      return false;
    }

    log.info('Green-PR bypass: injecting merge prompt instead of timing out', { sessionId });
    const injection = manager.injectPrompt(sessionId, GREEN_PR_PROMPT_TEXT, 'router');
    const state = getOrCreateState(sessionId);
    if (state.inactivityTimer !== undefined) {
      clearTimeout(state.inactivityTimer);
      state.inactivityTimer = undefined;
    }
    resetInactivityTimer(sessionId, acp);

    injection.catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Green-PR bypass: merge prompt injection rejected', { sessionId, error: msg });
      // Shutdown (drain) or an earlier end: only log, so a resumable session is not marked failed.
      if (!registry.has(sessionId) || !sessionStates.has(sessionId)) return;
      const handle = registry.get(sessionId);
      const current = sessionStates.get(sessionId);
      if (current?.inactivityTimer !== undefined) {
        clearTimeout(current.inactivityTimer);
        current.inactivityTimer = undefined;
      }
      endInactivityTimeout(sessionId, handle?.acp ?? acp, null);
    });
    return true;
  }

  /**
   * End a session that timed out for inactivity: write the timeout_inactivity termination unless
   * the verifier already ended it (`verifiedTerminal`), then remove and kill the session.
   */
  function endInactivityTimeout(
    sessionId: string,
    acp: ACPClient,
    verifiedTerminal: 'merged' | 'closed_without_merge' | null,
  ): void {
    if (verifiedTerminal === null) {
      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason: 'timeout_inactivity',
        });
      } catch {
        // Best effort
      }

      try {
        sessionFiles.updateMeta(sessionId, {
          status: 'failed',
          completed_at: Math.floor(Date.now() / 1000),
          termination_reason: 'timeout_inactivity',
        });
      } catch {
        // Meta may already be in terminal state
      }
    }

    removeAndKillSession(sessionId, acp, 'Failed to kill inactivity-timed-out session');
  }

  /**
   * Remove a session that has ended and kill its agent: the end shared by the inactivity
   * watchdog and the close timer's verified-result path (papercuts W1 task 6.1). Fires
   * onSessionEnded before removal so the callback sees the final meta, and removes the
   * registry entry before the kill so monitorSubprocessExit cannot overwrite the end.
   */
  function removeAndKillSession(sessionId: string, acp: ACPClient, killFailureMessage: string): void {
    const handle = registry.get(sessionId);
    const reason = (() => {
      try { return sessionFiles.readMeta(sessionId).termination_reason ?? 'timeout_inactivity'; } catch { return 'timeout_inactivity'; }
    })();
    fireOnSessionEnded(sessionId, handle?.repo ?? undefined, reason);
    registry.remove(sessionId);
    clearSessionTimers(sessionId);
    clearPendingWakesForSession(sessionId);
    removeSessionWorktree(sessionId);
    sessionStates.delete(sessionId);

    markTerminalAndNotifyReaper(sessionId);
    onSessionEnd?.(sessionId);

    acp.kill()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(killFailureMessage, { sessionId, error: msg });
      })
      .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true }));
  }

  // --- Turn-end close timer (C1; papercuts W1 tasks 2.1 and 2.2) -----------

  /** The close-timer state of a session, created on first use. */
  function turnEndCloseOf(sessionId: string): TurnEndCloseTimerState {
    const state = getOrCreateState(sessionId);
    state.turnEndClose ??= {
      startedAt: 0,
      finalMessage: '',
      isActive: false,
      scheduledFiresAt: 0,
      quotaExceeded: false,
      githubErrorRetries: 0,
    };
    return state.turnEndClose;
  }

  /**
   * Arm the close timer with `finalMessage` as the candidate final message, replacing any
   * armed timer. The delay is TURN_END_CLOSE_WAIT_MINUTES when the message matches
   * TURN_END_WAIT_MESSAGE_REGEX, otherwise turnEndCloseMinutes. When it fires it closes the
   * session (fireTurnEndClose).
   */
  function resetTurnEndCloseTimer(sessionId: string, finalMessage: string): void {
    disarmTurnEndCloseTimer(sessionId);
    const state = getOrCreateState(sessionId);
    state.closeTimerGeneration += 1;
    const close = turnEndCloseOf(sessionId);
    const now = Date.now();
    const minutes = TURN_END_WAIT_MESSAGE_REGEX.test(finalMessage)
      ? TURN_END_CLOSE_WAIT_MINUTES
      : turnEndCloseMinutes;
    close.finalMessage = finalMessage;
    close.startedAt = now;
    close.isActive = true;
    close.scheduledFiresAt = now + minutes * 60_000;

    // Suspend the inactivity timer (design C1, timer precedence). The notification that
    // precedes the turn end has already started a 5-minute inactivity timer, which would
    // fire before a 6-minute close timer; arming clears it, and resetInactivityTimer then
    // does nothing until the close timer is cancelled or fires.
    if (state.inactivityTimer !== undefined) {
      clearTimeout(state.inactivityTimer);
      state.inactivityTimer = undefined;
    }

    state.turnEndCloseTimer = setTimeout(() => {
      state.turnEndCloseTimer = undefined;
      close.isActive = false;
      fireTurnEndClose(sessionId);
    }, minutes * 60_000);
  }

  /**
   * Fire the close timer (requirement 1.9; papercuts W1 task 6.1). A session that is no longer
   * registered is left alone (requirement 1.15). Without a wired verify the session closes
   * directly. With one, the handler verifies the PRs while `completing` is set and then acts on
   * the result: `verified` ends the session through the same paths as a watchdog verify, the
   * close is abandoned when an agent event or a prompt enqueue arrived during verify
   * (requirements 1.14, 1.17), and an `unknown_session` result takes no further close action.
   * `prs_still_open` and `github_error` resume the inactivity timer for now; task 7.1 replaces
   * that default with the retry handling.
   */
  function fireTurnEndClose(sessionId: string): void {
    if (!registry.has(sessionId)) return;
    const generation = getOrCreateState(sessionId).closeTimerGeneration;
    const reason = turnEndCloseReason(turnEndCloseOf(sessionId).finalMessage);
    if (verify === undefined) {
      completeAfterTurnEnd(sessionId, reason);
      return;
    }
    void (async () => {
      setCompleting(sessionId, true);
      let result: VerifyResult;
      try {
        result = await verifyWithDeadline(verify, sessionId);
      } catch (err: unknown) {
        setCompleting(sessionId, false);
        const msg = err instanceof Error ? err.message : String(err);
        log.error('turn-end close: verify threw, close abandoned', { sessionId, error: msg });
        resumeInactivityTimer(sessionId);
        return;
      }
      setCompleting(sessionId, false);

      // Requirement 1.15: a session removed during verify is left untouched.
      const handle = registry.get(sessionId);
      if (handle === undefined) return;
      // Row 18: an agent event or a prompt enqueue during verify cancels the close, which
      // changes the generation (or leaves a prompt pending); abandon it and create no timer.
      if (sessionStates.get(sessionId)?.closeTimerGeneration !== generation || handle.turnQueue.pending() > 0) {
        log.info('turn-end close abandoned: an event or prompt arrived during verify', { sessionId });
        resumeInactivityTimer(sessionId);
        return;
      }

      if (!result.verified && result.reason === 'github_error') {
        retryAfterGithubError(sessionId, result.error);
        return;
      }
      clearGithubErrorRetries(sessionId);
      if (result.verified) {
        if (result.termination_reason === 'merged') {
          // The verifier's own callback returned early while `completing` was set, so the
          // merge completes the session here, through completeSession's grace period.
          manager.handleVerifiedMerged(sessionId);
        } else {
          // Not handleVerifiedMerged: that would record a `merged` stream entry.
          removeAndKillSession(sessionId, handle.acp, 'Failed to kill session after turn-end close verify');
        }
        return;
      }
      switch (result.reason) {
        case 'no_prs':
        case 'already_verified':
          completeAfterTurnEnd(sessionId, reason);
          return;
        case 'unknown_session':
        case 'prs_still_open':
          resumeInactivityTimer(sessionId);
          return;
      }
    })();
  }

  /**
   * `verify` raced against verifyDeadlineMs, as the inactivity watchdog races it (papercuts W1
   * task 7.1, requirement 1.16). A deadline expiry resolves as a `github_error` result, so it is
   * retried like any other GitHub error. A rejection of `verify` propagates to the caller.
   */
  async function verifyWithDeadline(verifyFn: VerifySessionFn, sessionId: string): Promise<VerifyResult> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<VerifyResult>((resolve) => {
      deadlineTimer = setTimeout(() => {
        resolve({ verified: false, reason: 'github_error', error: `verify timed out after ${verifyDeadlineMs}ms` });
      }, verifyDeadlineMs);
    });
    try {
      return await Promise.race([verifyFn(sessionId), deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /**
   * A `github_error` outcome of the close timer (papercuts W1 task 7.1, requirement 1.13): log it,
   * then re-arm the close timer with its original duration, or resume the inactivity timer once
   * TURN_END_GITHUB_ERROR_MAX_RETRIES consecutive retries are used. It never closes the session.
   * A session that is gone, or that has a prompt pending, is left as it is.
   */
  function retryAfterGithubError(sessionId: string, error: string): void {
    const handle = registry.get(sessionId);
    if (handle === undefined) return;
    if (handle.turnQueue.pending() > 0) {
      resumeInactivityTimer(sessionId);
      return;
    }
    const close = turnEndCloseOf(sessionId);
    if (close.githubErrorRetries >= TURN_END_GITHUB_ERROR_MAX_RETRIES) {
      log.warn('turn-end close: GitHub error retry limit reached, resuming inactivity timer', {
        sessionId,
        error,
        maxRetries: TURN_END_GITHUB_ERROR_MAX_RETRIES,
      });
      resumeInactivityTimer(sessionId);
      return;
    }
    close.githubErrorRetries += 1;
    log.warn('turn-end close: GitHub error, re-arming close timer', {
      sessionId,
      error,
      retry: close.githubErrorRetries,
      maxRetries: TURN_END_GITHUB_ERROR_MAX_RETRIES,
    });
    resetTurnEndCloseTimer(sessionId, close.finalMessage);
  }

  /** Clear the consecutive github_error retry count of a session, if it has state. */
  function clearGithubErrorRetries(sessionId: string): void {
    const close = sessionStates.get(sessionId)?.turnEndClose;
    if (close !== undefined) close.githubErrorRetries = 0;
  }

  /**
   * Call completeSession from the close timer. A rejection is logged, the close timer is
   * disarmed and the suspended inactivity timer resumes, so no rejection goes unhandled and the
   * session keeps a watchdog (requirement 1.18).
   */
  function completeAfterTurnEnd(sessionId: string, reason: string): void {
    manager.completeSession(sessionId, reason).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('turn-end close: completeSession failed', { sessionId, error: msg });
      // Requirement 1.12: an open PR is `prs_still_open` — cancel the close, resume inactivity.
      if (err instanceof OpenPRsError) {
        clearGithubErrorRetries(sessionId);
        disarmTurnEndCloseTimer(sessionId);
        resumeInactivityTimer(sessionId);
        return;
      }
      // Requirement 1.13: a GitHub verification failure is `github_error` and counts toward the limit.
      if (msg.startsWith(GITHUB_VERIFICATION_FAILED_PREFIX)) {
        retryAfterGithubError(sessionId, msg.slice(GITHUB_VERIFICATION_FAILED_PREFIX.length));
        return;
      }
      // Requirement 1.18: any other rejection cancels the close and resumes inactivity.
      disarmTurnEndCloseTimer(sessionId);
      resumeInactivityTimer(sessionId);
    });
  }

  /**
   * Resume the inactivity timer of a registered or still-starting session. resetInactivityTimer
   * does nothing while the close timer is armed, so this is safe to call in any state.
   */
  function resumeInactivityTimer(sessionId: string): void {
    const acp = acpOf(sessionId);
    if (acp !== undefined) resetInactivityTimer(sessionId, acp);
  }

  /**
   * Clear the armed close timer handle without resuming the inactivity timer. Returns whether
   * a timer was armed. The accumulated final message is kept. Every call advances the arm
   * generation, armed or not, so an event that cancels during a fire-time verify is noticed.
   */
  function disarmTurnEndCloseTimer(sessionId: string): boolean {
    const state = sessionStates.get(sessionId);
    if (state === undefined) return false;
    state.closeTimerGeneration += 1;
    if (state.turnEndClose !== undefined) state.turnEndClose.isActive = false;
    if (state.turnEndCloseTimer === undefined) return false;
    clearTimeout(state.turnEndCloseTimer);
    state.turnEndCloseTimer = undefined;
    return true;
  }

  /**
   * The client of a registered or still-starting session, used to restart its inactivity
   * timer. Undefined when the session is gone.
   */
  function acpOf(sessionId: string): ACPClient | undefined {
    return registry.get(sessionId)?.acp ?? startingSessions.get(sessionId)?.acp;
  }

  /**
   * Cancel the armed close timer, if any, and resume the suspended inactivity timer
   * (design C1: resumed when the close timer is cancelled). The accumulated final message is kept.
   */
  function cancelTurnEndCloseTimer(sessionId: string): void {
    // A real event ends any run of github_error retries (requirement 1.16), armed or not.
    clearGithubErrorRetries(sessionId);
    if (!disarmTurnEndCloseTimer(sessionId)) return;
    const acp = acpOf(sessionId);
    if (acp !== undefined) resetInactivityTimer(sessionId, acp);
  }

  // --- Resend probe (C3; papercuts W1 task 10.1) ----------------------------

  /**
   * Stop the probe: clear its first-period timer and mark it inactive. The probe state is kept
   * so a later cancel can match its promptId.
   */
  function stopResendProbe(sessionId: string): void {
    const state = sessionStates.get(sessionId);
    if (state === undefined) return;
    if (state.resendProbeTimer !== undefined) {
      clearTimeout(state.resendProbeTimer);
      state.resendProbeTimer = undefined;
    }
    if (state.resendProbe !== undefined) state.resendProbe.isActive = false;
  }

  /**
   * Arm the resend probe for an injected prompt at the moment the turn queue delivers it
   * (papercuts W1 task 10.1, requirements 3.1, 3.7, 3.9). Not armed while the session is
   * completing. Arming clears an inactivity timer that is already pending, so a timer last reset
   * by an earlier notification cannot fire before the probe; resetInactivityTimer then does
   * nothing until the probe is cancelled or stops.
   */
  function startResendProbe(sessionId: string, promptId: string, originalPrompt: string): void {
    if (!registry.has(sessionId)) return;
    const state = getOrCreateState(sessionId);
    if (state.completionFlag || state.graceTimer !== undefined) return;

    stopResendProbe(sessionId);
    if (state.inactivityTimer !== undefined) {
      clearTimeout(state.inactivityTimer);
      state.inactivityTimer = undefined;
    }

    state.resendProbe = {
      promptId,
      originalPrompt,
      lastEventAt: Date.now(),
      isActive: true,
      resent: false,
      resendDelivered: false,
    };
    state.resendProbeTimer = setTimeout(() => {
      state.resendProbeTimer = undefined;
      onResendProbeFirstPeriodEnd(sessionId, promptId);
    }, PROMPT_RESEND_TIMEOUT_MINUTES * 60_000);
  }

  /**
   * Cancel the probe of `promptId` because the agent answered it with a real event (requirement
   * 3.6), then resume the inactivity timer. A probe for another prompt, or none, is left alone.
   */
  function cancelResendProbe(sessionId: string, promptId: string): void {
    const probe = sessionStates.get(sessionId)?.resendProbe;
    if (probe === undefined || !probe.isActive || probe.promptId !== promptId) return;
    stopResendProbe(sessionId);
    resumeInactivityTimer(sessionId);
  }

  /**
   * End of the first quiet period (papercuts W1 task 12.1, requirements 3.1 to 3.3). Triggers
   * exactly once: cancels the hung turn, which is this prompt's own turn because the probe armed
   * at its delivery, and enqueues the single resend as a router prompt. The second quiet period
   * starts at the enqueue, not at delivery, so an agent that ignores session/cancel cannot keep
   * the probe waiting until max lifetime. The inactivity timer stays suspended throughout.
   */
  function onResendProbeFirstPeriodEnd(sessionId: string, promptId: string): void {
    if (!registry.has(sessionId)) return;
    const state = sessionStates.get(sessionId);
    const probe = state?.resendProbe;
    if (state === undefined || probe === undefined || !probe.isActive) return;
    if (probe.promptId !== promptId || probe.resent) return;
    const handle = registry.get(sessionId);
    if (handle === undefined) return;

    probe.resent = true;
    try {
      handle.acp.cancel();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('session/cancel failed before resend', { sessionId, promptId, error: msg });
    }

    const resendEnqueued = handle.turnQueue.enqueue(probe.originalPrompt, 'router', undefined, () =>
      onResendDelivering(sessionId, promptId),
    );
    sessionFiles.appendStream(sessionId, {
      ts: new Date().toISOString(),
      source: 'router',
      type: STREAM_EVENT_PROMPT_RESENT,
      promptId,
    });
    log.info('Resending silent prompt', { sessionId, promptId });

    state.resendProbeTimer = setTimeout(() => {
      state.resendProbeTimer = undefined;
      onResendProbeSecondPeriodEnd(sessionId, promptId);
    }, PROMPT_RESEND_TIMEOUT_MINUTES * 60_000);

    resendEnqueued.catch((err: unknown) => {
      onResendEnqueueRejected(sessionId, promptId, err);
    });
  }

  /**
   * The resend is delivered once the cancelled turn frees the queue (papercuts W1 task 12.1).
   * It only records the delivery: it never arms a second probe, so the prompt is resent once.
   */
  function onResendDelivering(sessionId: string, promptId: string): void {
    const probe = sessionStates.get(sessionId)?.resendProbe;
    if (probe === undefined || probe.promptId !== promptId) return;
    probe.resendDelivered = true;
  }

  /**
   * End of the second quiet period with no real agent event (papercuts W1 task 12.1, requirement
   * 3.3): the prompt is dropped. Logs a warning, writes `prompt_dropped`, stops monitoring and
   * resumes the inactivity timer.
   */
  function onResendProbeSecondPeriodEnd(sessionId: string, promptId: string): void {
    if (!registry.has(sessionId)) return;
    const probe = sessionStates.get(sessionId)?.resendProbe;
    if (probe === undefined || !probe.isActive || probe.promptId !== promptId || !probe.resent) return;
    log.warn('Injected prompt dropped: no agent event after resend', {
      sessionId,
      promptId,
      resendDelivered: probe.resendDelivered,
    });
    dropResendProbe(sessionId, promptId);
  }

  /** The resend enqueue rejected: the prompt is dropped the same way (papercuts W1 task 12.1). */
  function onResendEnqueueRejected(sessionId: string, promptId: string, err: unknown): void {
    if (!registry.has(sessionId)) return;
    const probe = sessionStates.get(sessionId)?.resendProbe;
    if (probe === undefined || !probe.isActive || probe.promptId !== promptId) return;
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Resend of injected prompt failed, prompt dropped', { sessionId, promptId, error: msg });
    dropResendProbe(sessionId, promptId);
  }

  /** Write `prompt_dropped`, stop the probe and resume the inactivity timer. */
  function dropResendProbe(sessionId: string, promptId: string): void {
    sessionFiles.appendStream(sessionId, {
      ts: new Date().toISOString(),
      source: 'router',
      type: STREAM_EVENT_PROMPT_DROPPED,
      promptId,
    });
    stopResendProbe(sessionId);
    resumeInactivityTimer(sessionId);
  }

  /**
   * Whether the session has a registered PR without `merged_at`, read from meta.json. Undefined
   * when meta.json cannot be read: the caller then must not arm (the open-PR protection is this
   * check alone on the unwired verify path).
   */
  function readHasOpenPR(sessionId: string): boolean | undefined {
    try {
      const meta = sessionFiles.readMeta(sessionId);
      return meta.prs.some((pr) => pr.merged_at === undefined);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Close timer not armed: could not read session meta for the open-PR check', {
        sessionId,
        error: msg,
      });
      return undefined;
    }
  }

  /**
   * Arm the close timer unless the session is neither registered nor still starting, is
   * completing (completionFlag set or a grace period running), its turn queue holds a prompt
   * (requirement 1.17: a hung turn with a prompt queued behind it is never closed), the close
   * is disabled, the final message reports a usage limit, a quota meter is exhausted, or a
   * registered PR is still open (arm-time guards, requirements 1.3, 1.5, 1.6, 1.19).
   * A turn end can arrive before createSession registers the session, when the first
   * prompt's response shares a read with session/new; the starting entry covers that gap.
   * `atTurnEnd` refreshes the open-PR state from meta.json; an agent message chunk reuses it
   * and reads meta.json only while it is still unfilled.
   */
  function armTurnEndCloseIfIdle(sessionId: string, finalMessage: string, atTurnEnd: boolean): void {
    const handle = registry.get(sessionId);
    const starting = startingSessions.get(sessionId);
    if (handle === undefined && starting === undefined) return;
    if (starting?.aborted === true) return;
    const state = sessionStates.get(sessionId);
    if (state?.completionFlag === true || state?.graceTimer !== undefined) return;
    if ((handle?.turnQueue.pending() ?? 0) > 0) return;
    if (turnEndCloseMinutes === TURN_END_CLOSE_DISABLED) return;
    if (TURN_END_LIMIT_MESSAGE_REGEX.test(finalMessage)) return;
    const close = turnEndCloseOf(sessionId);
    if (close.quotaExceeded) return;
    if (atTurnEnd || close.hasOpenPR === undefined) {
      const openPR = readHasOpenPR(sessionId);
      if (openPR === undefined) return;
      close.hasOpenPR = openPR;
    }
    if (close.hasOpenPR) return;
    resetTurnEndCloseTimer(sessionId, finalMessage);
  }

  /**
   * Register the turn-end handler on a freshly spawned client. Called once per client, in
   * createSession and resumeSessions only. Only `end_turn` is a Turn_End.
   */
  function registerTurnEndHandler(sessionId: string, acp: ACPClient): void {
    acp.onTurnEnd?.((stopReason) => {
      if (stopReason !== 'end_turn') return;
      armTurnEndCloseIfIdle(sessionId, sessionStates.get(sessionId)?.turnEndClose?.finalMessage ?? '', true);
    });
  }

  /**
   * The session's turn queue. A prompt that is enqueued cancels the close timer, and one
   * that is delivered cancels it again and clears the accumulated final message.
   */
  function createSessionTurnQueue(sessionId: string, acp: ACPClient): TurnQueue {
    return createTurnQueue(
      acp,
      sessionFiles,
      sessionId,
      log,
      () => {
        cancelTurnEndCloseTimer(sessionId);
        const close = sessionStates.get(sessionId)?.turnEndClose;
        if (close !== undefined) close.finalMessage = '';
      },
      () => {
        cancelTurnEndCloseTimer(sessionId);
      },
    );
  }

  /** Apply one agent notification to the close timer (design C1 table, rows 1 to 4). */
  function applyTurnEndNotification(sessionId: string, classification: NotificationClassification): void {
    switch (classification.category) {
      case 'agent_message': {
        const close = turnEndCloseOf(sessionId);
        close.finalMessage += classification.text ?? '';
        close.quotaExceeded = false;
        cancelTurnEndCloseTimer(sessionId);
        armTurnEndCloseIfIdle(sessionId, close.finalMessage, false);
        return;
      }
      case 'tool_call':
        turnEndCloseOf(sessionId).finalMessage = '';
        cancelTurnEndCloseTimer(sessionId);
        return;
      case 'agent_activity':
        cancelTurnEndCloseTimer(sessionId);
        return;
      case 'usage':
        // Only an exhausted quota meter matters here: it blocks arming and cancels an armed timer.
        if (classification.quotaExceeded === true) {
          turnEndCloseOf(sessionId).quotaExceeded = true;
          cancelTurnEndCloseTimer(sessionId);
        }
        return;
    }
  }

  /**
   * Start a background notification consumer for a session.
   * Iterates over acp.notifications, translates each to a StreamEntry,
   * and writes via sessionFiles.appendStream.
   */
  function startNotificationConsumer(sessionId: string, acp: ACPClient): void {
    const consume = async (): Promise<void> => {
      try {
        for await (const notification of acp.notifications) {
          // Reset inactivity timer on every notification from the agent
          resetInactivityTimer(sessionId, acp);
          const classification = classifyNotification(notification);
          applyTurnEndNotification(sessionId, classification);
          // A real agent event answers an armed resend probe (papercuts W1 task 10.1, requirement
          // 3.6). Usage and quota updates are not real events and leave the probe running.
          if (classification.category !== 'usage') {
            const probe = sessionStates.get(sessionId)?.resendProbe;
            if (probe !== undefined && probe.isActive) cancelResendProbe(sessionId, probe.promptId);
          }

          const entry = translateNotification(notification);
          try {
            sessionFiles.appendStream(sessionId, entry);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error('Failed to append stream entry', { sessionId, error: msg });
          }

          // Check if this is a complete_session MCP call
          if (notification.method === 'session/notification') {
            const params = notification.params as Record<string, unknown> | undefined;
            if (params?.['type'] === 'mcp_call' && params?.['tool'] === 'complete_session') {
              getOrCreateState(sessionId).completionFlag = true;
            }

            // Track outbound comments from tool call results.
            // When the agent runs a shell command that produces a GitHub comment,
            // record the comment ID so the wake policy can filter self-authored webhooks.
            if (params?.['type'] === 'tool_result' || params?.['type'] === 'tool_call_update') {
              const command = params?.['command'] as string | undefined;
              const output = params?.['output'] as string | undefined
                ?? params?.['content'] as string | undefined
                ?? params?.['stdout'] as string | undefined;

              if (typeof command === 'string' && isCommentCommand(command) && typeof output === 'string') {
                const comments = extractCommentIds(output);
                for (const parsed of comments) {
                  try {
                    const repo = parsed.repo || '';
                    const prNumber = parsed.prNumber || 0;
                    db.insertOutboundComment(parsed.commentId, sessionId, repo, prNumber);
                    log.info('Tracked outbound comment', {
                      sessionId,
                      commentId: parsed.commentId,
                      repo,
                      prNumber,
                    });
                  } catch (err: unknown) {
                    const errMsg = err instanceof Error ? err.message : String(err);
                    log.warn('Failed to track outbound comment', { sessionId, error: errMsg });
                  }
                }
              }
            }
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('Notification consumer error', { sessionId, error: msg });
      }
    };

    // Fire and forget — runs in background
    consume().catch(() => {});
  }

  /**
   * Monitor subprocess exit and update meta.json accordingly.
   */
  function monitorSubprocessExit(sessionId: string, acp: ACPClient): void {
    acp.sessionEnded
      .then(() => {
        // Clear all timers
        clearSessionTimers(sessionId);

        // Only update if session is still in registry (not already terminated)
        if (!registry.has(sessionId)) {
          return;
        }

        try {
          const meta = sessionFiles.readMeta(sessionId);
          if (meta.status !== 'active') {
            // Already in terminal state
            const alreadyTerminalHandle = registry.get(sessionId);
            fireOnSessionEnded(sessionId, alreadyTerminalHandle?.repo ?? undefined, meta.termination_reason ?? 'unknown');
            registry.remove(sessionId);
            cleanSessionBuildOutputs(sessionId, { ending: true });
            return;
          }

          if (sessionStates.get(sessionId)?.completionFlag === true) {
            // Agent completed normally — emit session_ended BEFORE terminal meta
            sessionFiles.appendStream(sessionId, {
              ts: new Date().toISOString(),
              source: 'router',
              type: 'session_ended',
              reason: 'completed',
            });
            sessionFiles.updateMeta(sessionId, {
              status: 'completed',
              completed_at: Math.floor(Date.now() / 1000),
              termination_reason: 'completed',
            });
            log.info('Session completed', { sessionId });
          } else {
            // Subprocess exited without completion — emit session_ended BEFORE terminal meta
            sessionFiles.appendStream(sessionId, {
              ts: new Date().toISOString(),
              source: 'router',
              type: 'session_ended',
              reason: 'failed',
            });
            sessionFiles.updateMeta(sessionId, {
              status: 'failed',
              completed_at: Math.floor(Date.now() / 1000),
              termination_reason: 'failed',
            });
            log.warn('Session failed — subprocess exited without completion', { sessionId });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('Failed to update meta on subprocess exit', { sessionId, error: msg });
        }

        sessionStates.delete(sessionId);
        clearPendingWakesForSession(sessionId);
        removeSessionWorktree(sessionId);
        // Fire callback before registry removal so it sees the session is gone
        const normalExitHandle = registry.get(sessionId);
        const normalExitReason = (() => {
          try { return sessionFiles.readMeta(sessionId).termination_reason ?? 'unknown'; } catch { return 'unknown'; }
        })();
        fireOnSessionEnded(sessionId, normalExitHandle?.repo ?? undefined, normalExitReason);
        registry.remove(sessionId);
        markTerminalAndNotifyReaper(sessionId);
        cleanSessionBuildOutputs(sessionId, { ending: true });
        onSessionEnd?.(sessionId);
      })
      .catch(() => {});
  }

  /**
   * Set up an absolute max-lifetime timer for a session.
   * On expiry, SIGTERM → 5s → SIGKILL regardless of activity.
   */
  /** Meta status of a session, or undefined when its meta cannot be read. */
  function metaStatusOf(sessionId: string): string | undefined {
    try {
      return sessionFiles.readMeta(sessionId).status;
    } catch {
      return undefined;
    }
  }

  /**
   * Start the grace period after a session reached a terminal status (design C2): once it
   * expires, the agent process is killed. Shared by completeSession and blockSession. Clears the
   * max-lifetime timer, so a cap that expires inside the grace period cannot end the session a
   * second time with its own reason.
   */
  function startGraceKill(sessionId: string, handle: SessionHandle): void {
    const state = getOrCreateState(sessionId);
    if (state.lifetimeTimer !== undefined) {
      clearTimeout(state.lifetimeTimer);
      state.lifetimeTimer = undefined;
    }

    const graceTimer = setTimeout(() => {
      state.graceTimer = undefined;
      if (!registry.has(sessionId)) return;

      log.info('Grace period expired, terminating session', { sessionId });

      // Remove from registry before kill to prevent monitorSubprocessExit from overwriting
      const graceReason = (() => {
        try { return sessionFiles.readMeta(sessionId).termination_reason ?? 'unknown'; } catch { return 'unknown'; }
      })();
      fireOnSessionEnded(sessionId, handle.repo ?? undefined, graceReason);
      registry.remove(sessionId);
      clearSessionTimers(sessionId);
      removeSessionWorktree(sessionId);
      sessionStates.delete(sessionId);

      handle.acp
        .kill()
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('Failed to kill session after grace period', { sessionId, error: msg });
        })
        .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true }));
    }, gracePeriodMs);

    state.graceTimer = graceTimer;
  }

  function enforceMaxLifetime(sessionId: string, acp: ACPClient): void {
    const state = getOrCreateState(sessionId);
    const timer = setTimeout(() => {
      state.lifetimeTimer = undefined;
      if (!registry.has(sessionId)) return;

      log.warn('Session exceeded max lifetime, terminating', {
        sessionId,
        maxLifetimeMinutes: timeout.maxLifetimeMinutes,
      });

      // Emit session_ended BEFORE writing terminal meta
      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason: 'timeout_max_lifetime',
        });
      } catch {
        // Best effort
      }

      try {
        sessionFiles.updateMeta(sessionId, {
          status: 'failed',
          completed_at: Math.floor(Date.now() / 1000),
          termination_reason: 'timeout_max_lifetime',
        });
      } catch {
        // Meta may already be in terminal state
      }

      // Remove from registry before kill to prevent monitorSubprocessExit from overwriting
      const maxLifetimeHandle = registry.get(sessionId);
      fireOnSessionEnded(sessionId, maxLifetimeHandle?.repo ?? undefined, 'timeout_max_lifetime');
      registry.remove(sessionId);
      clearSessionTimers(sessionId);
      clearPendingWakesForSession(sessionId);
      removeSessionWorktree(sessionId);
      sessionStates.delete(sessionId);

      markTerminalAndNotifyReaper(sessionId);
      onSessionEnd?.(sessionId);

      acp
        .kill()
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('Failed to kill max-lifetime session', { sessionId, error: msg });
        })
        .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true }));
    }, maxLifetimeMs);

    state.lifetimeTimer = timer;
  }

  const manager: SessionManager & SessionBlocker = {
    async createSession(originalPrompt: string, repo?: string, readRepos?: string[], item?: string): Promise<SessionHandle> {
      // Agent process isolation (FR-4.6): refuse concurrent cross-project
      // sessions when useWorkerUid is on. The `force` flag does NOT bypass this.
      guardConcurrentProjectConflict(repo);

      const sessionId = crypto.randomUUID();
      const sessionLog = log.child({ sessionId });

      // 0. Resolve Bound_Project from Token_Store when available
      let boundProject: string | undefined;
      let boundProjectRepos: string[] | undefined;
      if (tokenStore !== undefined && repo !== undefined) {
        const projectName = tokenStore.findProjectByRepo(repo);
        if (projectName === undefined) {
          throw new Error(
            `Cannot create session: repo "${repo}" is not present in any project in the Token_Store`
          );
        }
        const project = tokenStore.getProject(projectName);
        if (project === undefined) {
          throw new Error(
            `Cannot create session: project "${projectName}" not found in Token_Store`
          );
        }
        boundProject = projectName;
        boundProjectRepos = [...project.repos];
        sessionLog.info('Bound_Project resolved', {
          project: projectName,
          repos: boundProjectRepos,
          credentialMode,
        });
      }

      // 0b. Resolve read_repos from explicit parameter or prompt frontmatter
      const readReposResult = resolveReadRepos(originalPrompt, readRepos);
      const boundProjectReadRepos = readReposResult.repos.length > 0
        ? readReposResult.repos
        : undefined;

      if (readReposResult.invalid.length > 0) {
        sessionLog.warn('Invalid read_repos entries ignored', {
          invalid: readReposResult.invalid,
        });
      }
      if (boundProjectReadRepos !== undefined) {
        sessionLog.info('read_repos resolved', { read_repos: boundProjectReadRepos });
      }

      // 1. Create session files on disk
      const paths = sessionFiles.createSession(sessionId, originalPrompt);
      if (repo !== undefined) {
        sessionFiles.updateMeta(sessionId, { repo });
      }
      // Stored even without a repo, so a session the daemon gave an item always names it.
      if (item !== undefined) {
        sessionFiles.updateMeta(sessionId, { item });
      }

      // Write credential metadata to session
      if (boundProject !== undefined && boundProjectRepos !== undefined) {
        const credMeta: Partial<SessionMeta> = {
          bound_project: boundProject,
          bound_project_repos: boundProjectRepos,
          credential_mode: credentialMode,
        };
        if (boundProjectReadRepos !== undefined) {
          credMeta.bound_project_read_repos = boundProjectReadRepos;
        }
        sessionFiles.updateMeta(sessionId, credMeta);
      } else if (boundProjectReadRepos !== undefined) {
        // read_repos can be set even without a bound project (standalone sessions)
        sessionFiles.updateMeta(sessionId, {
          bound_project_read_repos: boundProjectReadRepos,
        });
      }
      sessionLog.info('Session files created');

      // Record which adapter spawns this session, before the spawn, so a resume
      // rebuilds the same adapter even if the repo's config changes later.
      const adapterName = adapterNameFor?.(repo);
      if (adapterName !== undefined) {
        sessionFiles.updateMeta(sessionId, { adapter: adapterName });
      }

      // 2. Spawn ACP client. Pass the bound repo so the spawner can inject the
      //    repo-specific GitHub token as GITHUB_TOKEN into the child env.
      //    Always generate a per-session capability token for the agent socket
      //    (available in both modes; agent process isolation FR-4.4/FR-4.5).
      const capToken = crypto.randomUUID().replace(/-/g, '');
      capTokens.set(sessionId, capToken);
      let acp: ACPClient;
      let handle: SessionHandle;
      try {
        acp = acpSpawner(
          sessionId,
          repo,
          {
            useWorkerUid,
            capToken,
            agentSocketPath: agentSocketPath ?? '',
          },
          adapterName,
        );
        registerTurnEndHandler(sessionId, acp);
        // Count the session as starting until createSession settles (Requirement 8.1, 8.2).
        startingSessions.set(sessionId, { repo, acp });

        // 3. Initialize ACP handshake
        await acp.initialize();
        sessionLog.info('ACP initialized');

        // 4. Create ACP session and send initial prompt immediately
        //    Kiro exits if no prompt arrives shortly after session/new,
        //    so we pipeline both requests to prevent a gap.
        const acpSessionId = await acp.newSessionWithPrompt(
          process.cwd(),
          originalPrompt,
          mcpServersForSession(sessionId, capToken),
        );
        sessionLog.info('ACP session created with prompt', { acpSessionId });

        // Persist kiro_session_id for session resumption across daemon restarts
        sessionFiles.updateMeta(sessionId, { kiro_session_id: acpSessionId });

        // 6. Create per-session event queue + worker
        const eventQueue = createEventQueue();

        // 6b. Create per-session turn queue for serialized prompt delivery
        const turnQueue = createSessionTurnQueue(sessionId, acp);

        // 5. Build handle
        handle = {
          sessionId,
          repo,
          paths,
          acp,
          eventQueue,
          turnQueue,
          kiroPid: 0, // Will be set if available; subprocess PID is internal to ACPClient
          boundProject,
          boundProjectRepos,
        };

        // Shutdown may have aborted this start while newSessionWithPrompt was
        // pending; never register a session that abortStartingSessions ended.
        if (startingSessions.get(sessionId)?.aborted === true) {
          throw new Error('session start aborted at shutdown');
        }

        // 6. Insert into registry
        registry.add(handle);
      } catch (err: unknown) {
        await endFailedStart(sessionId, startingSessions.get(sessionId));
        throw err;
      } finally {
        startingSessions.delete(sessionId);
      }

      // Track worker sessions for the pkill guard (FR-4.7).
      if (useWorkerUid) {
        workerSessions.add(sessionId);
      }

      // 7. Append session_started stream entry
      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'session_started',
        original_prompt: originalPrompt,
      });

      // 7b. Record initial prompt
      sessionFiles.appendPrompt(sessionId, 'cli', originalPrompt);
      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'prompt_injected',
        prompt_source: 'cli',
      });

      // 8. Start background notification consumer
      startNotificationConsumer(sessionId, acp);

      // 9. Monitor subprocess exit for completion/failure detection
      monitorSubprocessExit(sessionId, acp);

      // 10. Start inactivity timer and max-lifetime timer
      resetInactivityTimer(sessionId, acp);
      enforceMaxLifetime(sessionId, acp);

      // 11. Install adapter hooks (e.g. KiroAdapter writes ~/.kiro/agents/agent-router.json).
      //     Fire-and-forget — best-effort. A hook installation failure never prevents the
      //     session from being returned to the caller; the ACP fallback handles verification.
      if (installHooksForSession !== undefined) {
        void installHooksForSession(sessionId).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          sessionLog.warn('installHooksForSession failed (session proceeds without hooks)', {
            error: msg,
          });
        });
      }

      sessionLog.info('Session created');
      return handle;
    },

    async injectPrompt(sessionId: string, prompt: string, source: PromptSource): Promise<void> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }

      // Delegate to the per-session turn queue for serialized delivery. Router and webhook
      // prompts arm the resend probe when the queue delivers them, not when they are queued
      // (papercuts W1 task 10.1); arming from the enqueue result would be too late.
      const onDelivering =
        source === 'router' || source === 'webhook'
          ? (): void => startResendProbe(sessionId, crypto.randomUUID(), prompt)
          : undefined;
      await handle.turnQueue.enqueue(prompt, source, undefined, onDelivering);

      log.info('Prompt injected', { sessionId, source });

      // ACP-fallback fast trigger: fire verification now that the agent
      // has finished processing the prompt. Fire-and-forget — single-flight
      // in the verifier handles dedup against any concurrent hook-path call
      // or complete_session MCP call.
      if (verify !== undefined) {
        void verify(sessionId).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('Post-sendPrompt verify failed', { sessionId, error: msg });
        });
      }
    },

    async registerPR(sessionId: string, repo: string, prNumber: number): Promise<void> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }

      // Upsert session-PR mapping in DB (re-registration from a new session wins)
      db.insertSession(repo, prNumber, sessionId);

      // A registered PR is open until verified: it blocks the close timer (requirement 1.6).
      turnEndCloseOf(sessionId).hasOpenPR = true;
      cancelTurnEndCloseTimer(sessionId);

      // Read current meta and append PR entry
      const meta = sessionFiles.readMeta(sessionId);
      const existingPR = meta.prs.find(
        (pr) => pr.repo === repo && pr.pr_number === prNumber,
      );

      if (existingPR === undefined) {
        const updatedPRs = [
          ...meta.prs,
          { repo, pr_number: prNumber, registered_at: Math.floor(Date.now() / 1000) },
        ];
        sessionFiles.updateMeta(sessionId, { prs: updatedPRs });
      }

      // Append pr_registered stream entry
      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'pr_registered',
        repo,
        pr_number: prNumber,
      });

      log.info('PR registered', { sessionId, repo, prNumber });
    },

    async mergePR(sessionId: string, repo: string, prNumber: number): Promise<MergePRResult> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }
      if (github === undefined) {
        throw new Error('GitHub client not configured; cannot merge PR');
      }

      // Security: refuse to merge a PR that wasn't registered with this session.
      const meta = sessionFiles.readMeta(sessionId);
      const registered = meta.prs.some((pr) => pr.repo === repo && pr.pr_number === prNumber);
      if (!registered) {
        throw new Error(
          `PR ${repo}#${prNumber} is not registered with session ${sessionId}; ` +
            `call register_pr first`,
        );
      }

      const slash = repo.indexOf('/');
      if (slash < 1 || slash === repo.length - 1) {
        throw new Error(`Invalid repo "${repo}": expected "owner/name"`);
      }
      const owner = repo.slice(0, slash);
      const name = repo.slice(slash + 1);

      const result = await github.mergePullRequest(owner, name, prNumber);

      sessionFiles.appendStream(sessionId, {
        ts: new Date().toISOString(),
        source: 'router',
        type: 'pr_merged',
        repo,
        pr_number: prNumber,
        sha: result.sha,
      });

      log.info('PR merged', { sessionId, repo, prNumber, sha: result.sha });

      return { sha: result.sha, message: result.message };
    },

    async completeSession(sessionId: string, reason: string): Promise<void> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }
      // A blocked session keeps its registry entry through its grace period. Rejecting here keeps
      // a second notification and a second grace timer from starting (design C2). Only `blocked`
      // is guarded: a verifier-confirmed merge writes terminal meta before it calls completeSession.
      if (metaStatusOf(sessionId) === 'blocked') {
        throw new Error(`Session ${sessionId} already ended blocked`);
      }

      // Delegate terminal-state authority to the centralized verifier when
      // wired. The verifier queries GitHub for each registered PR and writes
      // termination_reason from real state — never from the agent's reason
      // argument. This is the structural fix for the bug class where an
      // agent could claim merge while a PR remained open.
      //
      // When no verifier is wired (tests without a GitHub client) or when
      // the verifier reports no_prs/already_verified, fall through to write
      // the agent's reason directly — that's the only signal we have.
      let verifierWroteTerminal = false;
      if (verify !== undefined) {
        setCompleting(sessionId, true);
        let result: VerifyResult;
        try {
          result = await verify(sessionId);
        } finally {
          setCompleting(sessionId, false);
        }
        if (result.verified) {
          verifierWroteTerminal = true;
        } else if (result.reason === 'prs_still_open') {
          throw new OpenPRsError(result.open_prs);
        } else if (result.reason === 'github_error') {
          throw new Error(`${GITHUB_VERIFICATION_FAILED_PREFIX}${result.error}`);
        }
        // no_prs / already_verified / unknown_session → fall through
      }

      // Mark completion so monitorSubprocessExit knows this was intentional
      getOrCreateState(sessionId).completionFlag = true;

      // Clear pending wakes for this session's PRs
      clearPendingWakesForSession(sessionId);

      // Append session_ended stream entry BEFORE writing terminal meta
      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason,
        });
      } catch {
        // Best effort
      }

      // Write terminal state from the agent's reason only if the verifier
      // didn't already write one.
      if (!verifierWroteTerminal) {
        try {
          const terminationReason = reason as NonNullable<SessionMeta['termination_reason']>;
          sessionFiles.updateMeta(sessionId, {
            status: 'completed',
            completed_at: Math.floor(Date.now() / 1000),
            termination_reason: terminationReason,
          });
        } catch {
          // Meta may already be in terminal state
        }
      }

      markTerminalAndNotifyReaper(sessionId);
      onSessionEnd?.(sessionId);

      // Suppress inactivity timer — replace with grace period timer
      const state = getOrCreateState(sessionId);
      if (state.inactivityTimer !== undefined) {
        clearTimeout(state.inactivityTimer);
        state.inactivityTimer = undefined;
      }
      // The close timer must not outlive completion: agent messages during the grace period
      // would otherwise re-arm it and call completeSession a second time. Cleared without
      // resuming the inactivity timer, which the grace timer replaces.
      disarmTurnEndCloseTimer(sessionId);
      // The resend probe ends with completion too: a probe left armed would resend into a session
      // that is leaving the registry (papercuts W1 task 11.1, requirement 3.10).
      stopResendProbe(sessionId);

      log.info('Session auto-completed, starting grace period', {
        sessionId,
        reason,
        gracePeriodSeconds: timeout.gracePeriodAfterMergeSeconds,
      });

      // Start grace period timer — after it expires, kill the subprocess cleanly
      startGraceKill(sessionId, handle);
    },

    async blockSession(sessionId: string, blocked: BlockedMeta): Promise<void> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }
      if (sessionFiles.readMeta(sessionId).status !== 'active') {
        throw new Error(`Session ${sessionId} is not active`);
      }

      // Same end sequence as completeSession: completion flag, pending wakes, stream entry before
      // terminal meta, reaper and onSessionEnd, then the grace-period kill.
      getOrCreateState(sessionId).completionFlag = true;
      clearPendingWakesForSession(sessionId);

      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason: 'blocked',
        });
      } catch {
        // Best effort
      }

      sessionFiles.updateMeta(sessionId, {
        status: 'blocked',
        completed_at: Math.floor(Date.now() / 1000),
        termination_reason: 'blocked',
        blocked,
      });

      markTerminalAndNotifyReaper(sessionId);
      onSessionEnd?.(sessionId);

      const state = getOrCreateState(sessionId);
      if (state.inactivityTimer !== undefined) {
        clearTimeout(state.inactivityTimer);
        state.inactivityTimer = undefined;
      }
      disarmTurnEndCloseTimer(sessionId);
      stopResendProbe(sessionId);

      log.info('Session blocked, starting grace period', {
        sessionId,
        item: blocked.item,
        reasonCode: blocked.reason_code,
        gracePeriodSeconds: timeout.gracePeriodAfterMergeSeconds,
      });

      startGraceKill(sessionId, handle);
    },

    async terminateSession(sessionId: string, reason: 'terminated_cli' | 'terminated_web' | 'killed_by_operator' = 'terminated_cli', actor: string = 'local'): Promise<void> {
      const handle = registry.get(sessionId);
      if (handle === undefined) {
        throw new Error(`No active session found: ${sessionId}`);
      }

      // Clear all timers
      clearSessionTimers(sessionId);

      // Clear pending wakes for this session's PRs
      clearPendingWakesForSession(sessionId);

      // Clean up worktree
      removeSessionWorktree(sessionId);

      // Remove from registry first to prevent monitorSubprocessExit from double-updating
      fireOnSessionEnded(sessionId, handle.repo ?? undefined, reason);
      registry.remove(sessionId);
      sessionStates.delete(sessionId);

      // Kill the subprocess: SIGTERM → 5s → SIGKILL
      await handle.acp.kill();

      // Append session_ended stream entry BEFORE writing terminal meta
      try {
        sessionFiles.appendStream(sessionId, {
          ts: new Date().toISOString(),
          source: 'router',
          type: 'session_ended',
          reason,
          actor,
        });
      } catch {
        // Best effort
      }

      // Update meta.json to abandoned
      try {
        sessionFiles.updateMeta(sessionId, {
          status: 'abandoned',
          completed_at: Math.floor(Date.now() / 1000),
          termination_reason: reason,
        });
      } catch {
        // Meta may already be in terminal state if subprocess exited concurrently
      }

      // Build-output cleanup: the agent is dead, and the terminal meta was written (or its write failed).
      cleanSessionBuildOutputs(sessionId, { ending: true });

      // Shutdown the per-session event queue
      await handle.eventQueue.shutdown(5);

      markTerminalAndNotifyReaper(sessionId);
      onSessionEnd?.(sessionId);

      log.info('Session terminated', { sessionId, reason, actor });
    },

    handleVerifiedMerged(sessionId: string): void {
      if (!registry.has(sessionId)) return;
      const state = sessionStates.get(sessionId);
      if (state?.completing === true) return;
      // A grace timer means completeSession already ran; don't end it twice.
      if (state?.graceTimer !== undefined) return;
      manager.completeSession(sessionId, 'merged').catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('handleVerifiedMerged: completeSession failed', { sessionId, error: msg });
      });
    },

    getActiveSession(sessionId: string): SessionHandle | null {
      return registry.get(sessionId) ?? null;
    },

    // --- Agent process isolation (FR-4) ---

    setCapToken(sessionId: string, token: string): void {
      capTokens.set(sessionId, token);
    },

    validateCapToken(sessionId: string, token: string): boolean {
      const stored = capTokens.get(sessionId);
      if (stored === undefined || stored.length === 0) return false;
      if (typeof token !== 'string' || token.length === 0) return false;
      const a = Buffer.from(stored);
      const b = Buffer.from(token);
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    },

    getSessionRepo(sessionId: string): string | undefined {
      const handle = registry.get(sessionId);
      if (handle !== undefined) return handle.repo ?? undefined;
      // Fall back to on-disk meta for sessions not in the live registry.
      try {
        return sessionFiles.readMeta(sessionId).repo ?? undefined;
      } catch {
        return undefined;
      }
    },

    getSessionReadRepos(sessionId: string): string[] {
      try {
        return sessionFiles.readMeta(sessionId).bound_project_read_repos ?? [];
      } catch {
        return [];
      }
    },

    getWorktreePath(sessionId: string): string | undefined {
      try {
        return sessionFiles.readMeta(sessionId).worktree_path ?? undefined;
      } catch {
        return undefined;
      }
    },

    getActiveWorkerSessionCount(): number {
      return workerSessions.size;
    },

    hasActiveSessionForRepo(repo: string): boolean {
      if (registry.list().some((h) => h.repo === repo)) return true;
      for (const entry of startingSessions.values()) {
        if (entry.repo === repo) return true;
      }
      return false;
    },

    async resumeSessions(): Promise<{ resumed: number; terminated: number }> {
      const allSessions = sessionFiles.listSessions();
      const activeSessions = allSessions.filter((s) => s.status === 'active');
      let resumed = 0;
      let terminated = 0;

      for (const meta of activeSessions) {
        const sessionId = meta.session_id;
        const kiroSessionId = meta.kiro_session_id;
        const shutdownMarked = typeof meta.shutdown_at === 'number';

        if (kiroSessionId === undefined || kiroSessionId === '') {
          // No kiro_session_id — cannot resume, mark terminated
          log.warn('Cannot resume session: no kiro_session_id', { sessionId });
          abandonOnRestart(sessionId);
          terminated++;
          continue;
        }

        if (shutdownMarked && (meta.resume_count ?? 0) >= MAX_RESTART_RESUMES) {
          log.warn('Abandoning session: restart-resume limit reached', {
            sessionId,
            resumeCount: meta.resume_count,
          });
          abandonOnRestart(sessionId);
          terminated++;
          continue;
        }

        // Attempt to resume via session/load
        // The client this resume spawned, declared outside the try so the catch can kill it.
        let spawnedAcp: ACPClient | undefined;
        try {
          // FR-4.6: refuse to resume into a cross-project concurrent session.
          guardConcurrentProjectConflict(meta.repo);
          const capToken = crypto.randomUUID().replace(/-/g, '');
          capTokens.set(sessionId, capToken);
          const acp = acpSpawner(
            sessionId,
            meta.repo,
            {
              useWorkerUid,
              capToken,
              agentSocketPath: agentSocketPath ?? '',
            },
            meta.adapter,
          );
          spawnedAcp = acp;
          registerTurnEndHandler(sessionId, acp);
          await acp.initialize();
          await acp.loadSession(kiroSessionId, mcpServersForSession(sessionId, capToken));

          // Shutdown-marked resume: count it and clear the marker before the session goes live
          if (shutdownMarked) {
            sessionFiles.updateMeta(sessionId, {
              resume_count: (meta.resume_count ?? 0) + 1,
              shutdown_at: null,
            });
          }

          // Rebuild session handle
          const paths = sessionFiles.getSessionPaths(sessionId);

          const eventQueue = createEventQueue();
          const turnQueue = createSessionTurnQueue(sessionId, acp);

          const handle: SessionHandle = {
            sessionId,
            repo: meta.repo,
            paths,
            acp,
            eventQueue,
            turnQueue,
            kiroPid: 0,
            boundProject: meta.bound_project,
            boundProjectRepos: meta.bound_project_repos,
          };

          registry.add(handle);
          if (useWorkerUid) {
            workerSessions.add(sessionId);
          }
          startNotificationConsumer(sessionId, acp);
          monitorSubprocessExit(sessionId, acp);
          resetInactivityTimer(sessionId, acp);
          enforceMaxLifetime(sessionId, acp);

          log.info('Session resumed after restart', { sessionId, kiroSessionId });
          resumed++;

          if (shutdownMarked) {
            // Fire-and-forget: enqueue resolves only after the agent finishes the turn,
            // and startup must not block on it.
            // The resume prompt is a router prompt too, so it arms the probe at delivery (Q8).
            turnQueue
              .enqueue(ROUTER_RESUME_PROMPT, 'router', undefined, () =>
                startResendProbe(sessionId, crypto.randomUUID(), ROUTER_RESUME_PROMPT),
              )
              .catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                log.warn('Resume prompt delivery failed', { sessionId, error: msg });
              });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('Failed to resume session, marking terminated_by_restart', { sessionId, error: msg });
          // The agent this failed resume started must die before the abandon cleans its clone.
          if (spawnedAcp !== undefined) {
            await spawnedAcp.kill().catch((killErr: unknown) => {
              const killMsg = killErr instanceof Error ? killErr.message : String(killErr);
              log.error('Failed to kill client of failed resume', { sessionId, error: killMsg });
            });
          }
          abandonOnRestart(sessionId);
          terminated++;
        }
      }

      return { resumed, terminated };
    },

    abortStartingSessions,

    async shutdown(): Promise<void> {
      // Abort starting sessions first, before the early return for an empty
      // registry, so a second signal (forced exit) kills a still-starting client.
      await abortStartingSessions();

      const activeSessions = registry.list();
      log.info('Shutting down session manager', { activeCount: activeSessions.length });

      // Shut down the reaper first (cancel pending timers, stop sweep)
      reaper?.shutdown();

      // Clear all timers
      for (const [, state] of sessionStates) {
        if (state.inactivityTimer !== undefined) clearTimeout(state.inactivityTimer);
        if (state.turnEndCloseTimer !== undefined) clearTimeout(state.turnEndCloseTimer);
        if (state.lifetimeTimer !== undefined) clearTimeout(state.lifetimeTimer);
        if (state.graceTimer !== undefined) clearTimeout(state.graceTimer);
        if (state.resendProbeTimer !== undefined) clearTimeout(state.resendProbeTimer);
      }
      sessionStates.clear();

      if (activeSessions.length === 0) {
        log.info('Session manager shutdown complete');
        return;
      }

      // Separate idle-active from busy sessions
      const idle: SessionHandle[] = [];
      const busy: SessionHandle[] = [];
      for (const handle of activeSessions) {
        if (handle.turnQueue.busy() || handle.turnQueue.pending() > 0) {
          busy.push(handle);
        } else {
          idle.push(handle);
        }
      }

      log.info('Shutdown: session classification', {
        idle: idle.length,
        busy: busy.length,
      });

      // Terminate idle sessions immediately
      const idlePromises: Promise<void>[] = [];
      for (const handle of idle) {
        const { sessionId } = handle;
        if (leaveResumableAtShutdown(handle)) {
          detachResumableSession(handle, idlePromises);
          continue;
        }
        fireOnSessionEnded(sessionId, handle.repo ?? undefined, 'shutdown');
        registry.remove(sessionId);
        sessionStates.delete(sessionId);
        cleanupIsolationState(sessionId);
        removeSessionWorktree(sessionId);

        // Emit session_ended BEFORE writing terminal meta
        try {
          sessionFiles.appendStream(sessionId, {
            ts: new Date().toISOString(),
            source: 'router',
            type: 'session_ended',
            reason: 'shutdown',
          });
        } catch {
          // Best effort
        }

        try {
          sessionFiles.updateMeta(sessionId, {
            status: 'abandoned',
            completed_at: Math.floor(Date.now() / 1000),
            termination_reason: 'shutdown',
          });
        } catch {
          // Meta may already be in terminal state
        }

        idlePromises.push(
          handle.acp
            .kill()
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              log.error('Failed to kill idle session during shutdown', { sessionId, error: msg });
            })
            .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true })),
        );
        idlePromises.push(handle.eventQueue.shutdown(5).catch(() => {}));
      }
      await Promise.all(idlePromises);

      if (busy.length === 0) {
        log.info('Session manager shutdown complete');
        return;
      }

      // Wait up to shutdownDrainSeconds for busy sessions to finish their current turn
      log.info('Waiting for busy sessions to drain', {
        count: busy.length,
        budgetSeconds: shutdownDrainSeconds,
      });

      const drainDeadline = Date.now() + shutdownDrainSeconds * 1000;

      // Drain each busy session's turn queue (rejects pending, waits for in-flight)
      const drainPromises = busy.map((handle) =>
        handle.turnQueue.drain().catch(() => {}),
      );

      const budgetTimeout = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), shutdownDrainSeconds * 1000),
      );

      const drainResult = await Promise.race([
        Promise.all(drainPromises).then(() => 'drained' as const),
        budgetTimeout,
      ]);

      if (drainResult === 'drained') {
        log.info('All busy sessions drained within budget');
      } else {
        const remaining = busy.filter((h) => h.turnQueue.busy());
        log.warn('Drain budget expired, force-killing remaining sessions', {
          remainingCount: remaining.length,
        });
      }

      // Terminate all busy sessions (either they drained or budget expired)
      const busyPromises: Promise<void>[] = [];
      for (const handle of busy) {
        const { sessionId } = handle;
        if (leaveResumableAtShutdown(handle)) {
          detachResumableSession(handle, busyPromises);
          continue;
        }
        // Determine the termination reason for the callback
        const busyShutdownReason = (() => {
          try {
            const m = sessionFiles.readMeta(sessionId);
            return m.termination_reason ?? 'daemon_shutdown';
          } catch { return 'daemon_shutdown'; }
        })();
        fireOnSessionEnded(sessionId, handle.repo ?? undefined, busyShutdownReason);
        registry.remove(sessionId);
        sessionStates.delete(sessionId);
        cleanupIsolationState(sessionId);
        removeSessionWorktree(sessionId);

        // Check if the session already reached terminal state during drain
        try {
          const meta = sessionFiles.readMeta(sessionId);
          if (meta.status !== 'active') {
            // Already terminal — subprocess may have exited during drain
            busyPromises.push(
              handle.acp
                .kill()
                .catch(() => {})
                .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true })),
            );
            busyPromises.push(handle.eventQueue.shutdown(5).catch(() => {}));
            continue;
          }
        } catch {
          // Can't read meta — proceed with termination anyway
        }

        // Emit session_ended BEFORE writing terminal meta
        try {
          sessionFiles.appendStream(sessionId, {
            ts: new Date().toISOString(),
            source: 'router',
            type: 'session_ended',
            reason: 'shutdown',
          });
        } catch {
          // Best effort
        }

        try {
          sessionFiles.updateMeta(sessionId, {
            status: 'abandoned',
            completed_at: Math.floor(Date.now() / 1000),
            termination_reason: 'shutdown',
          });
        } catch {
          // Meta may already be in terminal state
        }

        busyPromises.push(
          handle.acp
            .kill()
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              log.error('Failed to kill busy session during shutdown', { sessionId, error: msg });
            })
            .finally(() => cleanSessionBuildOutputs(sessionId, { ending: true })),
        );
        busyPromises.push(handle.eventQueue.shutdown(5).catch(() => {}));
      }

      await Promise.all(busyPromises);
      log.info('Session manager shutdown complete');
    },
  };

  return manager;
}
