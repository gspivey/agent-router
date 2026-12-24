/**
 * CLI client binary for Agent Router.
 *
 * Entrypoint is `bin/agent-router.mjs`, which boots tsx and then imports
 * this file. Do not invoke this `.ts` file directly — `node --import tsx/esm`
 * resolves the tsx specifier relative to cwd, which breaks the CLI when
 * invoked from any directory outside the project root.
 *
 * Subcommands:
 *   prompt --new [--quiet] [--file <path>]   Create a new session
 *   prompt --session-id <id>                 Inject prompt into existing session
 *   ls [--all] [--full] [--limit N]                   List sessions
 *   tail <session_id> [--raw] [--prompts]    Tail session output
 *   terminate <session_id>                   Terminate a session
 *   prune-sessions [--retention-days N]      Prune old terminal session directories
 *
 * Connects to the daemon's Unix domain socket at <AGENT_ROUTER_HOME>/sock.
 */

import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as readline from 'node:readline';
import { selectVisibleSessions, sessionReason, DEFAULT_LS_LIMIT } from '../src/ls-pagination.js';
import { resolveSessionId } from '../src/session-id.js';
import { prettyPrint, type StreamEntryLike } from '../src/pretty-print.js';
import {
  blockedHoldPrunedWarning,
  selectSessionsToPrune,
  type SessionDirEntry,
} from '../src/prune-sessions.js';
import { formatContinuousRunLine } from '../src/ls-format.js';
import { parseUnholdArgs, formatUnholdOutput } from '../src/unhold-cli.js';
import type { BlockedMeta, SessionMeta } from '../src/session-files.js';

// ---------------------------------------------------------------------------
// ANSI color helpers
// ---------------------------------------------------------------------------

const GRAY = '\x1b[90m';
const RESET = '\x1b[0m';

// ---------------------------------------------------------------------------
// Socket path resolution
// ---------------------------------------------------------------------------

function resolveSocketPath(): string {
  const home = process.env['AGENT_ROUTER_HOME'] ?? path.join(os.homedir(), '.agent-router');
  return path.join(home, 'sock');
}

function resolveSessionsDir(): string {
  const home = process.env['AGENT_ROUTER_HOME'] ?? path.join(os.homedir(), '.agent-router');
  return path.join(home, 'sessions');
}

/**
 * Resolve a session-id prefix to a full session ID using the sessions directory.
 * Exits the process with an error if no match or ambiguous.
 */
function resolveSessionPrefix(prefix: string): string {
  const sessionsDir = resolveSessionsDir();
  let candidates: string[] = [];
  try {
    candidates = fs.readdirSync(sessionsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    // Directory doesn't exist — no candidates
  }

  const result = resolveSessionId(prefix, candidates);
  if (result.kind === 'match') return result.sessionId;

  if (result.kind === 'no_match') {
    process.stderr.write(`Error: no session matching prefix "${prefix}"\n`);
    process.exit(1);
  }

  // ambiguous
  process.stderr.write(`Error: ambiguous prefix "${prefix}" matches ${result.candidates.length} sessions:\n`);
  for (const c of result.candidates) {
    process.stderr.write(`  ${c}\n`);
  }
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Daemon IPC — send a JSON message over Unix socket, receive JSON response
// ---------------------------------------------------------------------------

function sendToDaemon(socketPath: string, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';

    socket.on('connect', () => {
      socket.write(JSON.stringify(msg) + '\n');
    });

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx);
        socket.destroy();
        try {
          resolve(JSON.parse(line) as Record<string, unknown>);
        } catch (e) {
          reject(new Error(`Invalid JSON response from daemon: ${line}`));
        }
      }
    });

    socket.on('error', (err: Error) => {
      reject(new Error(`Cannot connect to daemon socket at ${socketPath}: ${err.message}`));
    });

    socket.on('close', () => {
      if (buffer.trim()) {
        try {
          resolve(JSON.parse(buffer.trim()) as Record<string, unknown>);
        } catch {
          reject(new Error('Daemon closed connection without valid response'));
        }
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Tail a log file with follow semantics
// ---------------------------------------------------------------------------

function tailFile(
  filePath: string,
  opts: { raw: boolean },
): { stop: () => void } {
  let position = 0;
  let partialLine = '';
  let watcher: fs.FSWatcher | null = null;
  let stopped = false;

  function readNewContent(): void {
    if (stopped) return;

    let fd: number;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch {
      return; // File may not exist yet
    }

    try {
      const stat = fs.fstatSync(fd);
      if (stat.size <= position) return;

      const buf = Buffer.alloc(stat.size - position);
      fs.readSync(fd, buf, 0, buf.length, position);
      position = stat.size;

      const text = partialLine + buf.toString('utf-8');
      const lines = text.split('\n');

      // Last element may be a partial line
      partialLine = lines.pop() ?? '';

      for (const line of lines) {
        if (line.trim().length === 0) continue;

        if (opts.raw) {
          process.stdout.write(line + '\n');
        } else {
          try {
            const entry = JSON.parse(line) as StreamEntryLike;
            process.stdout.write(prettyPrint(entry) + '\n');
          } catch {
            // Not valid JSON — output as-is
            process.stdout.write(line + '\n');
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  // Initial read
  readNewContent();

  // Watch for changes
  try {
    watcher = fs.watch(filePath, () => {
      readNewContent();
    });
  } catch {
    // File may not exist yet — poll instead
  }

  // Also poll periodically as a fallback (fs.watch can miss events)
  const pollInterval = setInterval(() => {
    readNewContent();
  }, 500);

  return {
    stop(): void {
      stopped = true;
      if (watcher) {
        watcher.close();
        watcher = null;
      }
      clearInterval(pollInterval);
    },
  };
}

// ---------------------------------------------------------------------------
// Subcommand: prompt
// ---------------------------------------------------------------------------

async function cmdPrompt(args: string[]): Promise<void> {
  const socketPath = resolveSocketPath();

  let isNew = false;
  let quiet = false;
  let force = false;
  let sessionId: string | undefined;
  let filePath: string | undefined;
  let repo: string | undefined;

  // Parse flags
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--new') {
      isNew = true;
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--session-id') {
      sessionId = args[++i];
    } else if (arg === '--file') {
      filePath = args[++i];
    } else if (arg === '--repo') {
      repo = args[++i];
    }
  }

  if (!isNew && sessionId === undefined) {
    process.stderr.write('Usage: agent-router prompt --new [--quiet] [--force] [--repo <owner/name>] [--file <path>]\n');
    process.stderr.write('       agent-router prompt --session-id <id>\n');
    process.exit(1);
  }

  // Read prompt text
  let promptText: string;
  if (filePath !== undefined) {
    promptText = fs.readFileSync(filePath, 'utf-8').trim();
  } else if (!process.stdin.isTTY) {
    // Read from stdin
    promptText = await readStdin();
  } else {
    process.stderr.write('Error: prompt text must be provided via stdin or --file\n');
    process.exit(1);
  }

  if (promptText.length === 0) {
    process.stderr.write('Error: prompt text is empty\n');
    process.exit(1);
  }

  if (isNew) {
    // Create new session
    const msg: Record<string, unknown> = { op: 'new_session', prompt: promptText };
    if (repo !== undefined) msg['repo'] = repo;
    if (force) msg['force'] = true;
    const result = await sendToDaemon(socketPath, msg);

    if (result['error'] !== undefined) {
      process.stderr.write(`Error: ${result['error'] as string}\n`);
      process.exit(1);
    }

    const sid = result['session_id'] as string;
    const streamPath = result['stream_path'] as string;

    if (quiet) {
      // Print session_id and exit
      process.stdout.write(sid + '\n');
      return;
    }

    // Print session_id then tail
    process.stderr.write(`Session: ${sid}\n`);
    const tailer = tailFile(streamPath, { raw: false });

    // Handle SIGINT — stop tailing, exit 0
    process.on('SIGINT', () => {
      tailer.stop();
      process.exit(0);
    });

    // Keep process alive while tailing
    await new Promise<void>(() => {
      // Never resolves — we exit via SIGINT or session end
    });
  } else if (sessionId !== undefined) {
    // Inject prompt into existing session. Resolve a short prefix to the full
    // id first (exits the process on zero or ambiguous match), as tail and
    // terminate do.
    const resolvedSessionId = resolveSessionPrefix(sessionId);
    const result = await sendToDaemon(socketPath, {
      op: 'inject_prompt',
      session_id: resolvedSessionId,
      prompt: promptText,
    });

    if (result['error'] !== undefined) {
      process.stderr.write(`Error: ${result['error'] as string}\n`);
      process.exit(1);
    }

    process.stderr.write('Prompt injected.\n');
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => chunks.push(line));
    rl.on('close', () => resolve(chunks.join('\n').trim()));
  });
}

// ---------------------------------------------------------------------------
// Subcommand: ls
// ---------------------------------------------------------------------------

interface SessionMetaLike {
  session_id: string;
  status: string;
  created_at: number;
  prs: Array<{ repo: string; pr_number: number; merged_at?: number }>;
  original_prompt: string;
  termination_reason?: string;
  blocked?: Pick<BlockedMeta, 'reason_code'>;
}

/** DTO for continuous run entries returned by list_sessions. */
interface ContinuousRunDTOLike {
  repo: string;
  status: 'running' | 'stopped';
  stop_reason?: string;
  items_completed: number;
  current_session_id: string | null;
  phase?: string;
  started_at: number;
  stopped_at?: number;
}

function formatAge(createdAt: number): string {
  const diffSec = Math.floor(Date.now() / 1000) - createdAt;
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 3) + '...';
}

/** Render continuous runs section above the session list. */
function renderContinuousRuns(runs: ContinuousRunDTOLike[]): void {
  if (runs.length === 0) return;
  process.stdout.write('Continuous runs:\n');
  for (const run of runs) {
    process.stdout.write(formatContinuousRunLine(run) + '\n');
  }
  process.stdout.write('\n');
}

async function cmdLs(args: string[]): Promise<void> {
  let all = false;
  let full = false;
  let merged = false;
  let limit = DEFAULT_LS_LIMIT;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') {
      all = true;
    } else if (arg === '--full') {
      full = true;
    } else if (arg === '--merged') {
      merged = true;
    } else if (arg === '--limit') {
      const val = args[++i];
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 0) {
        process.stderr.write('Error: --limit must be a non-negative integer\n');
        process.exit(1);
      }
      limit = Math.floor(parsed);
    }
  }

  const socketPath = resolveSocketPath();
  const result = await sendToDaemon(socketPath, { op: 'list_sessions' });

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  // Render continuous runs section first (REQ-4.2, REQ-4.3)
  const continuousRuns = (result['continuous_runs'] ?? []) as ContinuousRunDTOLike[];
  renderContinuousRuns(continuousRuns);

  // Build a set of session IDs that are currently serving a continuous run
  const contSessionIds = new Set<string>(
    continuousRuns
      .map((r) => r.current_session_id)
      .filter((id): id is string => id !== null),
  );

  const sessions = result['sessions'] as SessionMetaLike[];
  if (sessions.length === 0) {
    process.stdout.write('No sessions.\n');
    return;
  }

  const visible = selectVisibleSessions(sessions, { all, limit, merged });

  // Table header
  const idWidth = full ? 36 : 10;
  const header = padRow('ID', 'Status', 'Age', 'PRs', 'Reason', 'Prompt', idWidth);
  process.stdout.write(header + '\n');
  process.stdout.write('-'.repeat(header.length) + '\n');

  for (const s of visible) {
    const rawId = full ? s.session_id : s.session_id.slice(0, 8);
    // Append [CONT] badge when this session is the active session of a continuous run
    const id = contSessionIds.has(s.session_id) ? `${rawId} [CONT]` : rawId;
    const status = s.status;
    const age = formatAge(s.created_at);
    const prs = s.prs.length > 0
      ? s.prs.map((p) => `${p.repo}#${p.pr_number}`).join(', ')
      : '-';
    const prompt = truncate(s.original_prompt.replace(/\n/g, ' '), 40);
    process.stdout.write(padRow(id, status, age, prs, sessionReason(s), prompt, idWidth) + '\n');
  }

  const hidden = sessions.length - visible.length;
  if (hidden > 0) {
    process.stdout.write(`${GRAY}(${hidden} more sessions hidden — use --all to show all)${RESET}\n`);
  }
}

function padRow(id: string, status: string, age: string, prs: string, reason: string, prompt: string, idWidth?: number): string {
  const w = idWidth ?? 10;
  return `${id.padEnd(w)} ${status.padEnd(12)} ${age.padEnd(6)} ${prs.padEnd(20)} ${reason.padEnd(16)} ${prompt}`;
}

// ---------------------------------------------------------------------------
// Subcommand: tail
// ---------------------------------------------------------------------------

async function cmdTail(args: string[]): Promise<void> {
  let sessionPrefix: string | undefined;
  let raw = false;
  let prompts = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--raw') {
      raw = true;
    } else if (arg === '--prompts') {
      prompts = true;
    } else if (sessionPrefix === undefined && !arg?.startsWith('--')) {
      sessionPrefix = arg;
    }
  }

  if (sessionPrefix === undefined) {
    process.stderr.write('Usage: agent-router tail <session_id> [--raw] [--prompts]\n');
    process.exit(1);
  }

  const sessionId = resolveSessionPrefix(sessionPrefix);
  const sessionsDir = resolveSessionsDir();
  const sessionDir = path.join(sessionsDir, sessionId);

  if (!fs.existsSync(sessionDir)) {
    process.stderr.write(`Error: session directory not found: ${sessionDir}\n`);
    process.exit(1);
  }

  const logFile = prompts
    ? path.join(sessionDir, 'prompts.log')
    : path.join(sessionDir, 'stream.log');

  const tailer = tailFile(logFile, { raw });

  // Handle SIGINT — stop tailing, exit 0
  process.on('SIGINT', () => {
    tailer.stop();
    process.exit(0);
  });

  // Keep process alive
  await new Promise<void>(() => {
    // Never resolves — exit via SIGINT
  });
}

// ---------------------------------------------------------------------------
// Subcommand: terminate
// ---------------------------------------------------------------------------

async function cmdTerminate(args: string[]): Promise<void> {
  const prefix = args[0];
  if (prefix === undefined || prefix.startsWith('--')) {
    process.stderr.write('Usage: agent-router terminate <session_id>\n');
    process.exit(1);
  }

  const sessionId = resolveSessionPrefix(prefix);
  const socketPath = resolveSocketPath();
  const result = await sendToDaemon(socketPath, {
    op: 'terminate_session',
    session_id: sessionId,
  });

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stderr.write('Session terminated.\n');
}

// ---------------------------------------------------------------------------
// Subcommand: kill
// ---------------------------------------------------------------------------

async function cmdKill(args: string[]): Promise<void> {
  let sessionPrefix: string | undefined;
  let reason: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--reason') {
      reason = args[++i];
    } else if (sessionPrefix === undefined && !arg?.startsWith('--')) {
      sessionPrefix = arg;
    }
  }

  if (sessionPrefix === undefined) {
    process.stderr.write('Usage: agent-router kill <session_id> [--reason <reason>]\n');
    process.exit(1);
  }

  const sessionId = resolveSessionPrefix(sessionPrefix);
  const socketPath = resolveSocketPath();
  const msg: Record<string, unknown> = { op: 'kill_session', session_id: sessionId };
  if (reason !== undefined) msg['reason'] = reason;

  const result = await sendToDaemon(socketPath, msg);

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stderr.write(`Session killed (reason: ${reason ?? 'killed_by_operator'}).\n`);
}

// ---------------------------------------------------------------------------
// Subcommand: complete-session
// ---------------------------------------------------------------------------

async function cmdCompleteSession(args: string[]): Promise<void> {
  let sessionPrefix: string | undefined;
  let reason: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--session-id') {
      sessionPrefix = args[++i];
    } else if (arg === '--reason') {
      reason = args[++i];
    } else if (sessionPrefix === undefined && !arg?.startsWith('--')) {
      sessionPrefix = arg;
    }
  }

  if (sessionPrefix === undefined) {
    process.stderr.write('Usage: agent-router complete-session --session-id <id> --reason <reason>\n');
    process.exit(1);
  }
  if (reason === undefined || reason.length === 0) {
    process.stderr.write('Error: --reason is required\n');
    process.exit(1);
  }

  const sessionId = resolveSessionPrefix(sessionPrefix);
  const socketPath = resolveSocketPath();
  const result = await sendToDaemon(socketPath, {
    op: 'complete_session',
    session_id: sessionId,
    reason,
  });

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stderr.write(`Session completed (reason: ${reason}).\n`);
}

// ---------------------------------------------------------------------------
// Subcommand: tokens
// ---------------------------------------------------------------------------

/**
 * Check if a token-check cache entry is still valid (less than 1 hour old).
 */
import { isCacheEntryValid } from '../src/token-check-cache.js';
export { isCacheEntryValid };

interface TokenCheckCache {
  checked_at: string;
  results: Record<string, { valid: boolean; error?: string; checked_at: string }>;
}

function resolveTokensFilePath(): string {
  const home = process.env['AGENT_ROUTER_HOME'] ?? path.join(os.homedir(), '.agent-router');
  return path.join(home, 'tokens.json');
}

function resolveCacheFilePath(): string {
  const home = process.env['AGENT_ROUTER_HOME'] ?? path.join(os.homedir(), '.agent-router');
  return path.join(home, '.token-check-cache.json');
}

function readCacheFile(): TokenCheckCache | null {
  const cachePath = resolveCacheFilePath();
  try {
    const content = fs.readFileSync(cachePath, 'utf-8');
    return JSON.parse(content) as TokenCheckCache;
  } catch {
    return null;
  }
}

function writeCacheFile(cache: TokenCheckCache): void {
  const cachePath = resolveCacheFilePath();
  const dir = path.dirname(cachePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${cachePath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(cache, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, cachePath);
}

interface TokenStatusProject {
  name: string;
  repoCount: number;
  expiryStatus: string;
  validationResult?: { valid: boolean; error?: string; checked_at: string };
}

function formatTokenStatus(projects: TokenStatusProject[], source: string): string {
  const lines: string[] = [];
  lines.push(`Source: ${source}`);
  lines.push('');

  if (projects.length === 0) {
    lines.push('No projects configured.');
    return lines.join('\n');
  }

  const header = 'PROJECT'.padEnd(20) + 'REPOS'.padEnd(8) + 'EXPIRY'.padEnd(16) + 'CHECK';
  lines.push(header);
  lines.push('-'.repeat(header.length));

  for (const p of projects) {
    const check = p.validationResult
      ? (p.validationResult.valid ? 'ok' : `FAIL: ${p.validationResult.error ?? 'unknown'}`)
      : '-';
    lines.push(
      p.name.padEnd(20) +
      String(p.repoCount).padEnd(8) +
      p.expiryStatus.padEnd(16) +
      check
    );
  }

  return lines.join('\n');
}

/**
 * Read tokens.json directly for offline fallback.
 * Returns project status without live validation.
 */
function readTokensOffline(): TokenStatusProject[] | null {
  const filePath = resolveTokensFilePath();
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(content) as { projects?: Record<string, { token: string; repos: string[]; expires_at?: string }> };
    if (!parsed.projects || typeof parsed.projects !== 'object') return null;

    const now = new Date();
    const projects: TokenStatusProject[] = [];

    for (const [name, entry] of Object.entries(parsed.projects)) {
      if (!entry || typeof entry !== 'object') continue;
      const repos = Array.isArray(entry.repos) ? entry.repos : [];
      let expiryStatus: string;
      if (entry.expires_at === undefined || entry.expires_at === null) {
        expiryStatus = 'no-expiry-set';
      } else {
        const expiresAt = new Date(entry.expires_at as string);
        const msUntilExpiry = expiresAt.getTime() - now.getTime();
        const daysUntilExpiry = Math.ceil(msUntilExpiry / (24 * 60 * 60 * 1000));
        if (daysUntilExpiry <= 0) {
          expiryStatus = 'expired';
        } else if (daysUntilExpiry <= 14) {
          expiryStatus = 'expiring-soon';
        } else {
          expiryStatus = 'valid';
        }
      }
      projects.push({ name, repoCount: repos.length, expiryStatus });
    }

    return projects;
  } catch {
    return null;
  }
}

async function cmdTokens(args: string[]): Promise<void> {
  const sub = args[0];

  if (sub !== 'status' && sub !== undefined) {
    process.stderr.write('Usage: agent-router tokens status [--check]\n');
    process.exit(1);
  }

  let check = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--check') {
      check = true;
    }
  }

  const socketPath = resolveSocketPath();

  // Try daemon first
  try {
    const result = await sendToDaemon(socketPath, { op: 'tokens_status', check });

    if (result['error'] !== undefined) {
      process.stderr.write(`Error: ${result['error'] as string}\n`);
      process.exit(1);
    }

    const projects = result['projects'] as TokenStatusProject[];

    // If --check, update cache with results
    if (check) {
      const now = new Date();
      const cacheResults: Record<string, { valid: boolean; error?: string; checked_at: string }> = {};
      for (const p of projects) {
        if (p.validationResult) {
          cacheResults[p.name] = p.validationResult;
        }
      }
      writeCacheFile({ checked_at: now.toISOString(), results: cacheResults });
    }

    process.stdout.write(formatTokenStatus(projects, 'daemon (live)') + '\n');
  } catch {
    // Daemon unreachable — fall back to reading tokens.json directly
    const projects = readTokensOffline();
    if (projects === null) {
      process.stderr.write('Error: daemon offline and unable to read tokens.json\n');
      process.exit(1);
    }

    // If --check was requested, try to use cached results
    if (check) {
      const cache = readCacheFile();
      const now = new Date();
      if (cache) {
        for (const p of projects) {
          const cached = cache.results[p.name];
          if (cached && isCacheEntryValid(cached.checked_at, now)) {
            p.validationResult = cached;
          }
        }
      }
    }

    process.stdout.write(
      formatTokenStatus(projects, 'file (daemon offline; --check unavailable)') + '\n'
    );
  }
}

// ---------------------------------------------------------------------------
// Subcommand: cron
// ---------------------------------------------------------------------------

async function cmdCron(args: string[]): Promise<void> {
  const socketPath = resolveSocketPath();
  const sub = args[0];

  if (sub === 'list' || sub === undefined) {
    const result = await sendToDaemon(socketPath, { op: 'cron_list' });
    if (result['error'] !== undefined) {
      process.stderr.write(`Error: ${result['error'] as string}\n`);
      process.exit(1);
    }
    const entries = result['entries'] as Array<{
      name: string;
      repo: string;
      schedule: string;
      paused: boolean;
    }>;
    if (entries.length === 0) {
      process.stdout.write('No cron entries configured.\n');
      return;
    }
    const header = 'NAME'.padEnd(20) + 'REPO'.padEnd(25) + 'SCHEDULE'.padEnd(20) + 'STATE';
    process.stdout.write(header + '\n');
    process.stdout.write('-'.repeat(header.length) + '\n');
    for (const e of entries) {
      const state = e.paused ? 'paused' : 'active';
      process.stdout.write(
        e.name.padEnd(20) + e.repo.padEnd(25) + e.schedule.padEnd(20) + state + '\n',
      );
    }
    return;
  }

  if (sub === 'pause' || sub === 'resume') {
    const name = args[1];
    if (name === undefined || name.length === 0) {
      process.stderr.write(`Usage: agent-router cron ${sub} <name>\n`);
      process.exit(1);
    }
    const op = sub === 'pause' ? 'cron_pause' : 'cron_resume';
    const result = await sendToDaemon(socketPath, { op, name });
    if (result['error'] !== undefined) {
      process.stderr.write(`Error: ${result['error'] as string}\n`);
      process.exit(1);
    }
    process.stderr.write(`Cron "${name}" ${sub}d.\n`);
    return;
  }

  process.stderr.write(`Usage: agent-router cron [list|pause <name>|resume <name>]\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Subcommand: stop-continuous
// ---------------------------------------------------------------------------

async function cmdStopContinuous(args: string[]): Promise<void> {
  let repo: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--repo') {
      repo = args[++i];
    }
  }

  if (repo === undefined || repo.length === 0) {
    process.stderr.write('Usage: agent-router stop-continuous --repo <owner/repo>\n');
    process.exit(1);
  }

  // Validate format: must contain exactly one '/'
  const slashCount = (repo.match(/\//g) ?? []).length;
  if (slashCount !== 1 || repo.startsWith('/') || repo.endsWith('/')) {
    process.stderr.write(`Error: --repo must be in "owner/name" format, got "${repo}"\n`);
    process.exit(1);
  }

  const socketPath = resolveSocketPath();
  const result = await sendToDaemon(socketPath, { op: 'stop_continuous', repo });

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stdout.write(`Continuous run for ${repo} will stop after the current item completes.\n`);
}

// ---------------------------------------------------------------------------
// Subcommand: start-continuous
// ---------------------------------------------------------------------------

async function cmdStartContinuous(args: string[]): Promise<void> {
  let repo: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--repo') {
      repo = args[++i];
    }
  }

  if (repo === undefined || repo.length === 0) {
    process.stderr.write('Usage: agent-router start-continuous --repo <owner/repo>\n');
    process.exit(1);
  }

  // Validate format: must contain exactly one '/'
  const slashCount = (repo.match(/\//g) ?? []).length;
  if (slashCount !== 1 || repo.startsWith('/') || repo.endsWith('/')) {
    process.stderr.write(`Error: --repo must be in "owner/name" format, got "${repo}"\n`);
    process.exit(1);
  }

  const socketPath = resolveSocketPath();
  const result = await sendToDaemon(socketPath, { op: 'start_continuous', repo });

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stdout.write(`Continuous run started for ${repo} (trigger: cli).\n`);
}

// ---------------------------------------------------------------------------
// Subcommand: unhold
// ---------------------------------------------------------------------------

async function cmdUnhold(args: string[]): Promise<void> {
  const parsed = parseUnholdArgs(args);
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(1);
  }

  const socketPath = resolveSocketPath();
  const req: Record<string, unknown> = { op: 'unhold', repo: parsed.repo };
  if (parsed.item !== undefined) req['item'] = parsed.item;
  const result = await sendToDaemon(socketPath, req);

  if (result['error'] !== undefined) {
    process.stderr.write(`Error: ${result['error'] as string}\n`);
    process.exit(1);
  }

  process.stdout.write(`${formatUnholdOutput(parsed.repo, result['released'] as number)}\n`);
}

// ---------------------------------------------------------------------------
// Subcommand: prune-sessions
// ---------------------------------------------------------------------------

const DEFAULT_RETENTION_DAYS = 30;

/**
 * Read all session directories under `sessionsDir` and return entries with
 * their modification time (from meta.json if present, else directory mtime).
 */
function readSessionDirEntries(sessionsDir: string): SessionDirEntry[] {
  if (!fs.existsSync(sessionsDir)) return [];

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: SessionDirEntry[] = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    const sessionId = d.name;
    const metaPath = path.join(sessionsDir, sessionId, 'meta.json');

    // Use meta.json mtime if available, otherwise directory mtime.
    let modifiedAt: number;
    try {
      const stat = fs.statSync(metaPath);
      modifiedAt = Math.floor(stat.mtimeMs / 1000);
    } catch {
      try {
        const stat = fs.statSync(path.join(sessionsDir, sessionId));
        modifiedAt = Math.floor(stat.mtimeMs / 1000);
      } catch {
        continue; // unreadable — skip
      }
    }
    entries.push({ sessionId, modifiedAt });
  }
  return entries;
}

/**
 * Read session metadata from disk (best-effort; missing meta returns undefined).
 */
function readSessionMetasFromDisk(
  sessionsDir: string,
  sessionIds: string[],
): Map<string, SessionMeta> {
  const result = new Map<string, SessionMeta>();
  for (const sessionId of sessionIds) {
    const metaPath = path.join(sessionsDir, sessionId, 'meta.json');
    try {
      const raw = fs.readFileSync(metaPath, 'utf-8');
      const meta = JSON.parse(raw) as SessionMeta;
      result.set(sessionId, meta);
    } catch {
      // No meta or unreadable — skip; selectSessionsToPrune handles missing meta.
    }
  }
  return result;
}

async function cmdPruneSessions(args: string[]): Promise<void> {
  let retentionDays = DEFAULT_RETENTION_DAYS;
  let dryRun = false;
  let verbose = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--verbose') {
      verbose = true;
    } else if (arg === '--retention-days') {
      const val = Number(args[++i]);
      if (!Number.isFinite(val) || val <= 0) {
        process.stderr.write('Error: --retention-days must be a positive integer\n');
        process.exit(1);
      }
      retentionDays = Math.floor(val);
    }
  }

  const sessionsDir = resolveSessionsDir();
  const socketPath = resolveSocketPath();
  const retentionSeconds = retentionDays * 24 * 60 * 60;
  const nowSeconds = Math.floor(Date.now() / 1000);

  // Step 1: Get active session IDs from the daemon (best-effort — if daemon is
  // not running, fall back to relying on meta.json status field only).
  let activeIds = new Set<string>();
  try {
    const result = await sendToDaemon(socketPath, { op: 'list_sessions' });
    const sessions = result['sessions'] as Array<{ session_id: string; status: string }>;
    for (const s of sessions) {
      if (s.status === 'active') {
        activeIds.add(s.session_id);
      }
    }
    if (verbose) {
      process.stderr.write(
        `daemon: found ${activeIds.size} active session(s)\n`,
      );
    }
  } catch {
    process.stderr.write(
      'Warning: daemon is not running; relying on meta.json status for active session detection\n',
    );
  }

  // Step 2: Discover session directories and read metadata.
  const entries = readSessionDirEntries(sessionsDir);
  const sessionIds = entries.map((e) => e.sessionId);
  const metas = readSessionMetasFromDisk(sessionsDir, sessionIds);

  // Belt-and-suspenders: also mark sessions with meta.status === 'active' as active
  // even if daemon didn't list them.
  for (const [id, meta] of metas) {
    if (meta.status === 'active') {
      activeIds.add(id);
    }
  }

  // Step 3: Select candidates.
  const { toPrune, skippedActive, skippedTooNew, skippedNoMeta } = selectSessionsToPrune({
    entries,
    activeIds,
    metas,
    nowSeconds,
    retentionSeconds,
  });

  if (verbose || dryRun) {
    process.stderr.write(
      `Scanned: ${entries.length}  ` +
      `Skipped active: ${skippedActive}  ` +
      `Skipped too new: ${skippedTooNew}  ` +
      `Skipped no-terminal-at: ${skippedNoMeta}  ` +
      `To prune: ${toPrune.length}\n`,
    );
  }

  if (toPrune.length === 0) {
    process.stdout.write('No sessions to prune.\n');
    return;
  }

  // Step 4: Prune (or report).
  let pruned = 0;
  let errors = 0;

  for (const candidate of toPrune) {
    const sessionDir = path.join(sessionsDir, candidate.sessionId);
    const ageDays = Math.floor(candidate.reason.ageSeconds / 86400);
    const source = candidate.reason.ageSource === 'terminal_at' ? 'terminal_at' : 'dir_mtime';

    if (dryRun) {
      process.stdout.write(
        `[dry-run] would prune ${candidate.sessionId} ` +
        `(${ageDays}d old, age from ${source})\n`,
      );
      pruned++;
      continue;
    }

    if (!fs.existsSync(sessionDir)) {
      if (verbose) {
        process.stderr.write(`Already deleted: ${candidate.sessionId}\n`);
      }
      continue;
    }

    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      // `metas` was read before the deletion; a dropped hold is reported, never silent.
      const holdWarning = blockedHoldPrunedWarning(
        candidate.sessionId,
        metas.get(candidate.sessionId),
      );
      if (holdWarning !== null) {
        process.stderr.write(`${holdWarning}\n`);
      }
      if (verbose) {
        process.stdout.write(
          `Pruned: ${candidate.sessionId} ` +
          `(${ageDays}d old, age from ${source})\n`,
        );
      }
      pruned++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error pruning ${candidate.sessionId}: ${msg}\n`);
      errors++;
    }
  }

  if (dryRun) {
    process.stdout.write(`Would prune ${pruned} session(s) (dry run — no files deleted).\n`);
  } else {
    process.stdout.write(
      `Pruned ${pruned} session(s)${errors > 0 ? `, ${errors} error(s)` : ''}.\n`,
    );
  }

  if (errors > 0) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

function printUsage(): void {
  process.stderr.write(`Usage: agent-router <command> [options]

Commands:
  prompt --new [--quiet] [--force] [--repo <owner/name>] [--file <path>]
                                           Create a new session
  prompt --session-id <id>                 Inject prompt into existing session
  ls [--all] [--full] [--merged] [--limit N]          List sessions (default: 20 rows)
  tail <session_id> [--raw] [--prompts]    Tail session output
  terminate <session_id>                   Terminate a session
  kill <session_id> [--reason <reason>]    Kill a session (default: killed_by_operator)
  complete-session --session-id <id> --reason <reason>
                                           Signal session completion
  stop-continuous --repo <owner/repo>      Stop a continuous run after the current item
  start-continuous --repo <owner/repo>     Start a stopped continuous run (trigger: cli)
  unhold --repo <owner/repo> [--item <id>] Release a held item (all holds without --item)
  cron [list|pause <name>|resume <name>]   Manage cron schedules
  tokens status [--check]                  Show token health and expiry status
  prune-sessions [--retention-days N] [--dry-run] [--verbose]
                                           Prune session directories older than N days
                                           (default: 30). Skips active sessions by
                                           querying the daemon; falls back to meta.json.
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === undefined || command === '--help' || command === '-h') {
    printUsage();
    process.exit(command === undefined ? 1 : 0);
  }

  const subArgs = args.slice(1);

  switch (command) {
    case 'prompt':
      await cmdPrompt(subArgs);
      break;
    case 'ls':
      await cmdLs(subArgs);
      break;
    case 'tail':
      await cmdTail(subArgs);
      break;
    case 'terminate':
      await cmdTerminate(subArgs);
      break;
    case 'kill':
      await cmdKill(subArgs);
      break;
    case 'complete-session':
      await cmdCompleteSession(subArgs);
      break;
    case 'stop-continuous':
      await cmdStopContinuous(subArgs);
      break;
    case 'start-continuous':
      await cmdStartContinuous(subArgs);
      break;
    case 'unhold':
      await cmdUnhold(subArgs);
      break;
    case 'cron':
      await cmdCron(subArgs);
      break;
    case 'tokens':
      await cmdTokens(subArgs);
      break;
    case 'prune-sessions':
      await cmdPruneSessions(subArgs);
      break;
    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printUsage();
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
