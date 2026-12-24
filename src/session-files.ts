import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Logger } from './log.js';
import type { BlockedNeeds } from './task-types.js';

/** Session status and termination reason for a session that cannot finish its item. */
export const BLOCKED_STATUS = 'blocked' as const;
/** Entries kept from `blocked.options`. */
export const BLOCKED_OPTIONS_MAX_COUNT = 10;
/** Characters kept from each `blocked.options` entry. */
export const BLOCKED_OPTION_MAX_LENGTH = 200;
/** Runtime list behind the `BlockedNeeds` type; `parseBlockedReport` and the MCP enum both use it. */
export const BLOCKED_NEEDS_VALUES = ['credential', 'decision', 'access', 'other'] as const satisfies readonly BlockedNeeds[];
/** An item id: digits with an optional lowercase letter, such as `152` or `151a`. */
export const ITEM_ID_PATTERN = /^\d+[a-z]?$/;

/** The `blocked` object stored in `meta.json` for a blocked session. */
export interface BlockedMeta {
  item?: string;
  reason_code?: string;
  question?: string;
  /** Short choices the person picks between. */
  options?: string[];
  /** Kind of help needed. */
  needs?: BlockedNeeds;
  /** Unix seconds; set by unhold. */
  released_at?: number;
}

export interface StreamEntry {
  ts: string;
  source: 'router' | 'agent';
  type: string;
  [key: string]: unknown;
}

export interface SessionMeta {
  session_id: string;
  original_prompt: string;
  repo?: string;
  status: 'active' | 'completed' | 'abandoned' | 'failed' | 'blocked';
  created_at: number;
  completed_at: number | null;
  /** Set when a session ends `blocked` (report_outcome). */
  blocked?: BlockedMeta;
  /** The ROADMAP item the daemon picked for this session (papercuts W2 task 9.1). */
  item?: string;
  termination_reason?:
    | 'blocked'
    | 'timeout_inactivity'
    | 'timeout_max_lifetime'
    | 'completed'
    | 'failed'
    | 'terminated_cli'
    | 'terminated_web'
    | 'killed_by_operator'
    | 'shutdown'
    | 'merged'
    | 'closed_without_merge'
    | 'terminated_by_restart'
    | 'no_work_available'
    | `ended_without_report: ${string}`;
  kiro_session_id?: string;
  /** Adapter_Name of the adapter that spawned the session (e.g. `kiro`, `opencode`). */
  adapter?: string;
  /**
   * Unix seconds stamped by a clean daemon shutdown that left this session
   * resumable (status stays `active`). `null` after resumeSessions() clears it.
   * Its presence marks an OOM/stop-resume session for the resume path.
   */
  shutdown_at?: number | null;
  /**
   * Number of daemon-restart resumes this session has had. Never cleared.
   * resumeSessions() abandons a shutdown-marked session once this reaches 2.
   */
  resume_count?: number;
  /**
   * Whether the green-PR prompt has already been injected for this session (papercuts W1 task
   * 13.1, Requirement 4.4). The only copy of the flag; absent means false. Checked only when the
   * inactivity timer fires, so a daemon restart and resume cannot cause a second injection.
   */
  green_pr_injected?: boolean;
  prs: Array<{ repo: string; pr_number: number; registered_at: number; merged_at?: number }>;
  /** Project name this session is bound to for write operations. */
  bound_project?: string;
  /** Repos in the bound project (write-authorized). */
  bound_project_repos?: string[];
  /** Additional repos authorized for read-only access. */
  bound_project_read_repos?: string[];
  /** Credential delivery mode used for this session. */
  credential_mode?: 'env' | 'mcp';
  /** Unix timestamp set on ANY terminal transition (completed/failed/abandoned). */
  terminal_at?: number;
  /** Filesystem path to the session's agent working directory (worktree). */
  worktree_path?: string;
  /** Unix timestamp set after the reaper deletes the worktree. */
  worktree_reaped_at?: number;
}

export type PromptSource = 'cli' | 'webhook' | 'cron' | 'mcp' | 'web' | 'router';

export interface PromptEntry {
  ts: string;
  source: PromptSource;
  prompt: string;
}

export interface SessionPaths {
  dir: string;
  meta: string;
  stream: string;
  prompts: string;
}

export interface SessionFiles {
  createSession(sessionId: string, originalPrompt: string): SessionPaths;
  appendStream(sessionId: string, entry: StreamEntry): void;
  appendPrompt(sessionId: string, source: PromptSource, prompt: string): void;
  updateMeta(sessionId: string, patch: Partial<SessionMeta>): void;
  readMeta(sessionId: string): SessionMeta;
  listSessions(): SessionMeta[];
  sessionExists(sessionId: string): boolean;
  getSessionPaths(sessionId: string): SessionPaths;
  /** Atomically set worktree_reaped_at on a session regardless of status. */
  writeWorktreeReapedAt(sessionId: string, timestamp: number): void;
}

/** Narrow writer for `blocked.released_at`, kept off SessionFiles so existing test doubles stay unchanged. */
export interface BlockedReleaseWriter {
  writeBlockedReleasedAt(sessionId: string, releasedAt: number): void;
}

const VALID_STATUSES = new Set(['active', 'completed', 'abandoned', 'failed', BLOCKED_STATUS]);
const TERMINAL_STATUSES = new Set(['completed', 'abandoned', 'failed', BLOCKED_STATUS]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBlockedNeeds(value: unknown): value is BlockedNeeds {
  return typeof value === 'string' && BLOCKED_NEEDS_VALUES.some((v) => v === value);
}

/** Non-empty string, or undefined for anything else (absent, empty, or not a string). */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Cut a string to `max` characters (code points), not UTF-16 units. */
function cutToCharacters(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

/**
 * Validate the `blocked` argument of a `report_outcome` call.
 *
 * Returns the stored BlockedMeta, or `null` when the report must be rejected. A `null` or
 * `undefined` report yields `{}` (a run-wide hold once stored). A numeric `item` is read as its
 * decimal string; an `item` that is present and not a valid id rejects the whole report.
 * Empty `question`/`reason_code` and `null` `options`/`needs` are left out. Empty options are
 * dropped before the BLOCKED_OPTIONS_MAX_COUNT cap, and each kept option is cut to
 * BLOCKED_OPTION_MAX_LENGTH characters. `released_at` is never set here.
 */
export function parseBlockedReport(blocked: unknown): BlockedMeta | null {
  if (blocked === undefined || blocked === null) return {};
  if (!isPlainObject(blocked)) return null;

  const out: BlockedMeta = {};

  const rawItem = blocked['item'];
  if (rawItem !== undefined && rawItem !== null) {
    let item: string | undefined;
    if (typeof rawItem === 'number') {
      item = String(rawItem);
    } else if (typeof rawItem === 'string') {
      item = rawItem.length === 0 ? undefined : rawItem;
    } else {
      return null;
    }
    if (item !== undefined) {
      if (!ITEM_ID_PATTERN.test(item)) return null;
      out.item = item;
    }
  }

  const question = nonEmptyString(blocked['question']);
  if (question !== undefined) out.question = question;

  const reasonCode = nonEmptyString(blocked['reason_code']);
  if (reasonCode !== undefined) out.reason_code = reasonCode;

  const rawOptions = blocked['options'];
  if (rawOptions !== undefined && rawOptions !== null) {
    if (!Array.isArray(rawOptions) || !rawOptions.every((o): o is string => typeof o === 'string')) {
      return null;
    }
    const kept = rawOptions
      .filter((o) => o.length > 0)
      .slice(0, BLOCKED_OPTIONS_MAX_COUNT)
      .map((o) => cutToCharacters(o, BLOCKED_OPTION_MAX_LENGTH));
    if (kept.length > 0) out.options = kept;
  }

  const rawNeeds = blocked['needs'];
  if (rawNeeds !== undefined && rawNeeds !== null) {
    if (!isBlockedNeeds(rawNeeds)) return null;
    out.needs = rawNeeds;
  }

  return out;
}

function isValidStatus(s: string): s is SessionMeta['status'] {
  return VALID_STATUSES.has(s);
}

function isTerminalStatus(s: string): boolean {
  return TERMINAL_STATUSES.has(s);
}

/**
 * Strip embedded newlines from all string values in an object.
 * This ensures each NDJSON line is truly a single line.
 */
function stripNewlines(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      result[key] = value.replace(/\r?\n/g, ' ');
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Atomically write content to a file using temp-file-plus-rename.
 * Writes to a temp file in the same directory, fsyncs, then renames.
 */
function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}`);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * Append a line to a file with fsync for durability.
 */
function appendLineSync(filePath: string, line: string): void {
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, line + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sessionPaths(rootDir: string, sessionId: string): SessionPaths {
  const dir = path.join(rootDir, 'sessions', sessionId);
  return {
    dir,
    meta: path.join(dir, 'meta.json'),
    stream: path.join(dir, 'stream.log'),
    prompts: path.join(dir, 'prompts.log'),
  };
}

export function createSessionFiles(rootDir: string, log?: Logger): SessionFiles & BlockedReleaseWriter {
  // Ensure root directory structure exists
  const sessionsDir = path.join(rootDir, 'sessions');
  const daemonLogPath = path.join(rootDir, 'daemon.log');

  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  if (!fs.existsSync(daemonLogPath)) {
    fs.writeFileSync(daemonLogPath, '');
  }

  return {
    createSession(sessionId: string, originalPrompt: string): SessionPaths {
      const paths = sessionPaths(rootDir, sessionId);

      try {
        fs.mkdirSync(paths.dir, { recursive: true });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log?.error('Failed to create session directory', { sessionId, error: msg });
        throw new Error(`Failed to create session directory: ${msg}`);
      }

      const meta: SessionMeta = {
        session_id: sessionId,
        original_prompt: originalPrompt,
        status: 'active',
        created_at: Math.floor(Date.now() / 1000),
        completed_at: null,
        prs: [],
      };

      try {
        // Write meta.json atomically
        atomicWriteFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');

        // Create empty stream.log and prompts.log
        fs.writeFileSync(paths.stream, '');
        fs.writeFileSync(paths.prompts, '');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log?.error('Failed to create session files', { sessionId, error: msg });
        throw new Error(`Failed to create session files: ${msg}`);
      }

      return paths;
    },

    appendStream(sessionId: string, entry: StreamEntry): void {
      const paths = sessionPaths(rootDir, sessionId);
      const sanitized = stripNewlines(entry as Record<string, unknown>);
      const line = JSON.stringify(sanitized);
      appendLineSync(paths.stream, line);
    },

    appendPrompt(sessionId: string, source: PromptSource, prompt: string): void {
      const paths = sessionPaths(rootDir, sessionId);
      const entry: PromptEntry = {
        ts: new Date().toISOString(),
        source,
        prompt: prompt.replace(/\r?\n/g, ' '),
      };
      const line = JSON.stringify(entry);
      appendLineSync(paths.prompts, line);
    },

    updateMeta(sessionId: string, patch: Partial<SessionMeta>): void {
      const paths = sessionPaths(rootDir, sessionId);

      // Read current meta
      let raw: string;
      try {
        raw = fs.readFileSync(paths.meta, 'utf-8');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read meta.json for session ${sessionId}: ${msg}`);
      }

      const current = JSON.parse(raw) as SessionMeta;

      // Refuse to modify non-active sessions (except for reaper-specific fields)
      if (current.status !== 'active') {
        const allowedTerminalFields = new Set(['worktree_reaped_at', 'terminal_at', 'worktree_path']);
        const patchKeys = Object.keys(patch);
        const allAllowed = patchKeys.every((k) => allowedTerminalFields.has(k));
        if (!allAllowed) {
          throw new Error(
            `Cannot modify session ${sessionId}: status is '${current.status}', only 'active' sessions can be modified`
          );
        }
      }

      // Validate status transition if status is being changed
      if (patch.status !== undefined && patch.status !== 'active') {
        if (!isTerminalStatus(patch.status)) {
          throw new Error(
            `Invalid status transition for session ${sessionId}: 'active' → '${patch.status}'`
          );
        }
      }

      const updated: SessionMeta = { ...current, ...patch };

      // Atomic write
      atomicWriteFileSync(paths.meta, JSON.stringify(updated, null, 2) + '\n');
    },

    readMeta(sessionId: string): SessionMeta {
      const paths = sessionPaths(rootDir, sessionId);
      const raw = fs.readFileSync(paths.meta, 'utf-8');
      const meta = JSON.parse(raw) as SessionMeta;
      // Normalize legacy 'terminated' value to 'terminated_cli'
      if ((meta.termination_reason as string) === 'terminated') {
        meta.termination_reason = 'terminated_cli';
      }
      return meta;
    },

    listSessions(): SessionMeta[] {
      const sessionsDir = path.join(rootDir, 'sessions');

      if (!fs.existsSync(sessionsDir)) {
        return [];
      }

      const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
      const metas: SessionMeta[] = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const metaPath = path.join(sessionsDir, entry.name, 'meta.json');
        try {
          const raw = fs.readFileSync(metaPath, 'utf-8');
          const meta = JSON.parse(raw) as SessionMeta;
          // Normalize legacy 'terminated' value to 'terminated_cli'
          if ((meta.termination_reason as string) === 'terminated') {
            meta.termination_reason = 'terminated_cli';
          }
          metas.push(meta);
        } catch {
          // Skip directories without valid meta.json
        }
      }

      // Sort by created_at descending
      metas.sort((a, b) => b.created_at - a.created_at);
      return metas;
    },

    sessionExists(sessionId: string): boolean {
      const paths = sessionPaths(rootDir, sessionId);
      return fs.existsSync(paths.dir);
    },

    getSessionPaths(sessionId: string): SessionPaths {
      return sessionPaths(rootDir, sessionId);
    },

    writeWorktreeReapedAt(sessionId: string, timestamp: number): void {
      const paths = sessionPaths(rootDir, sessionId);

      let raw: string;
      try {
        raw = fs.readFileSync(paths.meta, 'utf-8');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read meta.json for session ${sessionId}: ${msg}`);
      }

      const meta = JSON.parse(raw) as Record<string, unknown>;
      meta['worktree_reaped_at'] = timestamp;

      atomicWriteFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
    },

    writeBlockedReleasedAt(sessionId: string, releasedAt: number): void {
      const paths = sessionPaths(rootDir, sessionId);

      let raw: string;
      try {
        raw = fs.readFileSync(paths.meta, 'utf-8');
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read meta.json for session ${sessionId}: ${msg}`);
      }

      const meta = JSON.parse(raw) as SessionMeta;
      if (!meta.blocked) {
        throw new Error(`Session ${sessionId} has no blocked object`);
      }
      meta.blocked.released_at = releasedAt;

      atomicWriteFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
    },
  };
}
