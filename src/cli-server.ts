import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Logger } from './log.js';
import type { SessionManager } from './session-mgr.js';
import { OpenPRsError } from './session-mgr.js';
import type { BlockedReleaseWriter, SessionFiles } from './session-files.js';
import { releaseHolds } from './holds.js';
import type { Database } from './db.js';
import type { ScheduledTask } from 'node-cron';
import type { TokenStore } from './token-store.js';
import type { AgentRouterConfig } from './config.js';

export interface CronEntry {
  name: string;
  schedule: string;
  repo: string;
}

export interface CliRequest {
  op:
    | 'new_session'
    | 'list_sessions'
    | 'inject_prompt'
    | 'terminate_session'
    | 'kill_session'
    | 'register_pr'
    | 'merge_pr'
    | 'session_status'
    | 'complete_session'
    | 'cron_list'
    | 'cron_pause'
    | 'cron_resume'
    | 'get_session_project'
    | 'get_token'
    | 'tokens_status'
    | 'register_worktree'
    | 'report_outcome'
    | 'stop_continuous'
    | 'start_continuous'
    | 'unhold';
  [key: string]: unknown;
}

export interface CliServer {
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

type OpHandler = (req: CliRequest) => Promise<Record<string, unknown>>;

/**
 * Payload routed to the active `AttemptRunner` when an agent calls the
 * `report_outcome` MCP tool (Requirement 7.2a). The daemon wires a sink that
 * resolves the session's running attempt and records the self-report. The
 * `pr_url` field is forwarded end-to-end (HIGH-5).
 */
export interface AttemptOutcomePayload {
  sessionId: string;
  outcome: string;
  reason_code: string | null;
  reason: string | null;
  blocked: unknown;
  pr_url: string | null;
}

/**
 * The sink returns `true` when the self-report was accepted (a running attempt
 * matched and the outcome was in the agent-declarable enum), `false` otherwise
 * (so the agent/daemon falls through to the file/mechanical path).
 */
export type AttemptOutcomeSink = (payload: AttemptOutcomePayload) => boolean;

export function createCliServer(deps: {
  socketPath: string;
  sessionMgr: SessionManager;
  sessionFiles: SessionFiles;
  log: Logger;
  db?: Database;
  cronTasks?: ScheduledTask[];
  cronEntries?: CronEntry[];
  tokenStore?: TokenStore;
  agentRunsDir?: string;
  attemptOutcomeSink?: AttemptOutcomeSink;
  continuousRunner?: import('./continuous-runner.js').ContinuousRunner;
  /** Current config (hot-reloaded); `start_continuous` looks up the repo's cron entry here. */
  getConfig?: () => AgentRouterConfig;
  /** Sets `blocked.released_at` for `unhold`; the daemon passes its session files. */
  blockedReleaseWriter?: BlockedReleaseWriter;
}): CliServer {
  const { socketPath, sessionMgr, sessionFiles, log, db, cronTasks, cronEntries, tokenStore, agentRunsDir, attemptOutcomeSink } = deps;
  const continuousRunner = deps.continuousRunner;
  const getConfig = deps.getConfig;
  const blockedReleaseWriter = deps.blockedReleaseWriter;

  let server: net.Server | null = null;
  const activeConnections = new Set<net.Socket>();

  // --- Op handlers ---

  const handlers: Record<string, OpHandler> = {
    async list_sessions(): Promise<Record<string, unknown>> {
      const sessions = sessionFiles.listSessions();
      const continuous_runs = continuousRunner?.listRuns() ?? [];
      return { sessions, continuous_runs };
    },

    async stop_continuous(req: CliRequest): Promise<Record<string, unknown>> {
      const repo = req['repo'];
      if (typeof repo !== 'string' || repo.length === 0) {
        throw new Error('Missing or empty "repo" parameter');
      }
      if (!continuousRunner) {
        throw new Error('Continuous runner not configured');
      }
      continuousRunner.requestStop(repo);
      return { ok: true };
    },

    async start_continuous(req: CliRequest): Promise<Record<string, unknown>> {
      const repo = req['repo'];
      if (typeof repo !== 'string' || repo.length === 0) {
        throw new Error('Missing or empty "repo" parameter');
      }
      if (!continuousRunner || !getConfig) {
        throw new Error('Continuous runner not configured');
      }
      const config = getConfig();
      const repoConfig = config.repos.find((r) => `${r.owner}/${r.name}` === repo);
      if (repoConfig === undefined) {
        throw new Error(`Repo "${repo}" is not configured`);
      }
      if (repoConfig.continuous !== true) {
        throw new Error(`Repo "${repo}" is not a continuous repo (set continuous: true)`);
      }
      if (continuousRunner.getRunState(repo)?.status === 'running') {
        throw new Error(`A continuous run for "${repo}" is already running`);
      }
      // A one-shot or manual session for this repo would collide with the run's first session.
      if (sessionMgr.hasActiveSessionForRepo(repo)) {
        throw new Error(`Active session already exists for repo "${repo}"`);
      }
      const cronEntry = config.cron.find((c) => c.repo === repo);
      if (cronEntry === undefined) {
        throw new Error(`No cron entry for repo "${repo}"; the continuous run needs one for its prompt`);
      }
      await continuousRunner.startRun(cronEntry, repoConfig, 'cli');
      return { ok: true };
    },

    async unhold(req: CliRequest): Promise<Record<string, unknown>> {
      const repo = req['repo'];
      if (typeof repo !== 'string' || repo.length === 0) {
        throw new Error('Missing or empty "repo" parameter');
      }
      const item = req['item'];
      if (item !== undefined && (typeof item !== 'string' || item.length === 0)) {
        throw new Error('"item" must be a non-empty string when given');
      }
      if (!blockedReleaseWriter) {
        throw new Error('unhold is not available');
      }
      if (!getConfig) {
        throw new Error('unhold is not configured');
      }
      const config = getConfig();
      if (!config.repos.some((r) => `${r.owner}/${r.name}` === repo)) {
        throw new Error(`Repo "${repo}" is not configured`);
      }
      // Releases only touch session files. The continuous runner is not consulted, so a stopped run stays stopped.
      const released = releaseHolds(
        {
          listSessions: () => sessionFiles.listSessions(),
          writeBlockedReleasedAt: (id, t) => blockedReleaseWriter.writeBlockedReleasedAt(id, t),
        },
        repo,
        item,
        Math.floor(Date.now() / 1000),
      );
      return { ok: true, released };
    },

    async new_session(req: CliRequest): Promise<Record<string, unknown>> {
      const prompt = req['prompt'];
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new Error('Missing or empty "prompt" parameter');
      }
      const repo = typeof req['repo'] === 'string' ? req['repo'] : undefined;
      const force = req['force'] === true;
      const readRepos = Array.isArray(req['read_repos'])
        ? (req['read_repos'] as unknown[]).filter((r): r is string => typeof r === 'string')
        : undefined;

      // Collision detection: refuse if an active session exists for this repo
      if (repo !== undefined && !force && sessionMgr.hasActiveSessionForRepo(repo)) {
        throw new Error(
          `Active session already exists for repo "${repo}". Use --force to bypass.`,
        );
      }

      const handle = await sessionMgr.createSession(prompt, repo, readRepos);
      return {
        session_id: handle.sessionId,
        stream_path: handle.paths.stream,
        prompts_path: handle.paths.prompts,
      };
    },

    async inject_prompt(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      const prompt = req['prompt'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new Error('Missing or empty "prompt" parameter');
      }
      const source = typeof req['source'] === 'string' ? req['source'] : 'cli';
      await sessionMgr.injectPrompt(sessionId, prompt, source as 'cli');
      return { ok: true };
    },

    async report_outcome(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const outcome = req['outcome'];
      // Daemon-side validation against the agent-declarable enum (Requirement 7.2):
      // reject daemon-only outcomes and fall through to the file/mechanical path.
      if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'blocked') {
        return { ok: false, accepted: false, error: 'outcome must be one of succeeded|failed|blocked' };
      }
      if (attemptOutcomeSink === undefined) {
        // No attempt runner wired (e.g. the daemon is not running the task layer).
        return { ok: false, accepted: false, error: 'report_outcome not available in this daemon' };
      }
      const accepted = attemptOutcomeSink({
        sessionId,
        outcome,
        reason_code: typeof req['reason_code'] === 'string' ? req['reason_code'] : null,
        reason: typeof req['reason'] === 'string' ? req['reason'] : null,
        blocked: req['blocked'] ?? null,
        pr_url: typeof req['pr_url'] === 'string' ? req['pr_url'] : null,
      });
      return { ok: accepted, accepted };
    },

    async terminate_session(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      await sessionMgr.terminateSession(sessionId, 'terminated_cli', 'local');
      return { ok: true };
    },

    async kill_session(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const reason = typeof req['reason'] === 'string' && req['reason'].length > 0
        ? req['reason']
        : 'killed_by_operator';
      await sessionMgr.terminateSession(sessionId, 'killed_by_operator', reason);
      return { ok: true };
    },

    async register_pr(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const repo = req['repo'];
      if (typeof repo !== 'string' || repo.length === 0) {
        throw new Error('Missing or empty "repo" parameter');
      }
      const prNumber = req['pr_number'];
      if (typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0) {
        throw new Error('Missing or invalid "pr_number" parameter');
      }
      await sessionMgr.registerPR(sessionId, repo, prNumber);
      return { ok: true };
    },

    async merge_pr(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const repo = req['repo'];
      if (typeof repo !== 'string' || repo.length === 0) {
        throw new Error('Missing or empty "repo" parameter');
      }
      const prNumber = req['pr_number'];
      if (typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0) {
        throw new Error('Missing or invalid "pr_number" parameter');
      }
      const result = await sessionMgr.mergePR(sessionId, repo, prNumber);
      return { ok: true, sha: result.sha, message: result.message };
    },

    async session_status(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const meta = sessionFiles.readMeta(sessionId);
      return {
        original_prompt: meta.original_prompt,
        prs: meta.prs,
        status: meta.status,
      };
    },

    async complete_session(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const reason = req['reason'];
      if (typeof reason !== 'string' || reason.length === 0) {
        throw new Error('Missing or empty "reason" parameter');
      }
      try {
        await sessionMgr.completeSession(sessionId, reason);
      } catch (err) {
        if (err instanceof OpenPRsError) {
          // Structured error so the MCP layer can pass the open-PR list back
          // to the agent without losing the per-PR detail.
          return { error: err.message, open_prs: err.openPRs };
        }
        throw err;
      }
      return { ok: true };
    },

    async cron_list(): Promise<Record<string, unknown>> {
      if (!cronEntries || !db) {
        return { error: 'Cron not configured' };
      }
      const states = db.getAllCronStates();
      const stateMap = new Map(states.map((s) => [s.name, s.paused]));
      const entries = cronEntries.map((e) => ({
        name: e.name,
        repo: e.repo,
        schedule: e.schedule,
        paused: stateMap.get(e.name) ?? false,
      }));
      return { entries };
    },

    async cron_pause(req: CliRequest): Promise<Record<string, unknown>> {
      if (!cronEntries || !cronTasks || !db) {
        return { error: 'Cron not configured' };
      }
      const name = req['name'];
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error('Missing or empty "name" parameter');
      }
      const idx = cronEntries.findIndex((e) => e.name === name);
      if (idx === -1) {
        const known = cronEntries.map((e) => e.name);
        throw new Error(`Unknown cron name "${name}". Known: ${known.join(', ')}`);
      }
      db.setCronPaused(name, true);
      cronTasks[idx]!.stop();
      return { ok: true };
    },

    async cron_resume(req: CliRequest): Promise<Record<string, unknown>> {
      if (!cronEntries || !cronTasks || !db) {
        return { error: 'Cron not configured' };
      }
      const name = req['name'];
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error('Missing or empty "name" parameter');
      }
      const idx = cronEntries.findIndex((e) => e.name === name);
      if (idx === -1) {
        const known = cronEntries.map((e) => e.name);
        throw new Error(`Unknown cron name "${name}". Known: ${known.join(', ')}`);
      }
      db.setCronPaused(name, false);
      cronTasks[idx]!.start();
      return { ok: true };
    },

    async get_session_project(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { error: 'Missing or empty "session_id" parameter' };
      }
      const handle = sessionMgr.getActiveSession(sessionId);
      if (!handle) {
        return { error: `Session not found: ${sessionId}` };
      }
      if (!handle.boundProject || !handle.boundProjectRepos) {
        return { error: `Session "${sessionId}" has no bound project` };
      }
      const meta = sessionFiles.readMeta(sessionId);
      const readRepos = meta.bound_project_read_repos ?? [];
      return {
        project: handle.boundProject,
        repos: handle.boundProjectRepos,
        read_repos: readRepos,
      };
    },

    async get_token(req: CliRequest): Promise<Record<string, unknown>> {
      // The served project is derived solely from the caller's active session's
      // bound project — never from a caller-supplied name — so a session cannot
      // request another project's PAT (auth-credential-proxy-v2 Requirement 6).
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { error: 'Missing or empty "session_id" parameter' };
      }
      if (!tokenStore) {
        return { error: 'Token store not configured' };
      }
      const handle = sessionMgr.getActiveSession(sessionId);
      if (!handle) {
        return { error: `Session not found: ${sessionId}` };
      }
      if (!handle.boundProject) {
        return { error: `Session "${sessionId}" has no bound project` };
      }
      const project = handle.boundProject;
      const secret = tokenStore.getToken(project);
      if (!secret) {
        return { error: `No token found for project "${project}"` };
      }
      const projectEntry = tokenStore.getProject(project);
      const expiresAt = projectEntry?.expiresAt
        ? projectEntry.expiresAt.toISOString()
        : null;
      return { token: secret.reveal(), expires_at: expiresAt };
    },

    async tokens_status(req: CliRequest): Promise<Record<string, unknown>> {
      if (!tokenStore) {
        return { error: 'Token store not configured' };
      }
      const check = req['check'] === true;
      const tokenMap = tokenStore.getTokenMap();
      const now = new Date();

      const projects: Array<{
        name: string;
        repoCount: number;
        expiryStatus: string;
        validationResult?: { valid: boolean; error?: string; checked_at: string };
      }> = [];

      for (const [name, entry] of tokenMap.projects) {
        let expiryStatus: string;
        if (entry.expiresAt === undefined) {
          expiryStatus = 'no-expiry-set';
        } else {
          const msUntilExpiry = entry.expiresAt.getTime() - now.getTime();
          const daysUntilExpiry = Math.ceil(msUntilExpiry / (24 * 60 * 60 * 1000));
          if (daysUntilExpiry <= 0) {
            expiryStatus = 'expired';
          } else if (daysUntilExpiry <= 14) {
            expiryStatus = 'expiring-soon';
          } else {
            expiryStatus = 'valid';
          }
        }

        const projectResult: typeof projects[number] = { name, repoCount: entry.repos.length, expiryStatus };

        if (check) {
          const validationResult = await validateTokenLive(entry.token.reveal());
          projectResult.validationResult = {
            ...validationResult,
            checked_at: now.toISOString(),
          };
        }

        projects.push(projectResult);
      }

      return { projects };
    },

    async register_worktree(req: CliRequest): Promise<Record<string, unknown>> {
      const sessionId = req['session_id'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('Missing or empty "session_id" parameter');
      }
      const worktreePath = req['path'];
      if (typeof worktreePath !== 'string' || worktreePath.length === 0) {
        throw new Error('Missing or empty "path" parameter');
      }
      // Must be an absolute path
      if (!path.isAbsolute(worktreePath)) {
        throw new Error(`Invalid "path": must be an absolute path, got "${worktreePath}"`);
      }
      // Must be under agentRunsDir if configured
      if (agentRunsDir !== undefined) {
        const resolved = path.resolve(worktreePath);
        const resolvedBase = path.resolve(agentRunsDir);
        if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
          throw new Error(`Invalid "path": must be under "${agentRunsDir}"`);
        }
      }
      // Validate session is active
      const handle = sessionMgr.getActiveSession(sessionId);
      if (handle === null) {
        throw new Error(`No active session found: ${sessionId}`);
      }
      sessionFiles.updateMeta(sessionId, { worktree_path: worktreePath });
      return { ok: true };
    },
  };

  // --- Live token validation helper ---

  async function validateTokenLive(token: string): Promise<{ valid: boolean; error?: string }> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => { controller.abort(); }, 10_000);
      const response = await fetch('https://api.github.com/user', {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'agent-router',
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (response.status === 200) {
        return { valid: true };
      }
      if (response.status === 401) {
        return { valid: false, error: '401 Unauthorized' };
      }
      if (response.status === 403) {
        return { valid: false, error: '403 Forbidden' };
      }
      if (response.status === 429) {
        return { valid: false, error: 'rate-limited' };
      }
      return { valid: false, error: `HTTP ${response.status}` };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { valid: false, error: msg };
    }
  }

  // --- Connection handler ---

  function handleConnection(socket: net.Socket): void {
    activeConnections.add(socket);
    let buffer = '';

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();

      // Process all complete lines in the buffer
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);

        if (line.trim().length > 0) {
          processLine(line, socket);
        }

        newlineIdx = buffer.indexOf('\n');
      }
    });

    socket.on('close', () => {
      activeConnections.delete(socket);
    });

    socket.on('error', (err: Error) => {
      log.warn('CLI socket connection error', { error: err.message });
      activeConnections.delete(socket);
    });
  }

  function processLine(line: string, socket: net.Socket): void {
    // Parse and dispatch asynchronously, write response back
    void (async () => {
      let response: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          response = { error: 'Request must be a JSON object' };
        } else {
          const req = parsed as CliRequest;
          const op = req['op'];
          if (typeof op !== 'string') {
            response = { error: 'Missing "op" field' };
          } else {
            const handler = handlers[op];
            if (!handler) {
              response = { error: `Unknown op: ${op}` };
            } else {
              response = await handler(req);
            }
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof SyntaxError
          ? 'Invalid JSON'
          : err instanceof Error ? err.message : String(err);
        response = { error: msg };
      }

      try {
        if (!socket.destroyed) {
          socket.write(JSON.stringify(response) + '\n');
        }
      } catch {
        // Socket may have been closed; best effort
      }
    })();
  }

  return {
    async start(): Promise<void> {
      // Remove stale socket file if it exists
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // File doesn't exist — that's fine
      }

      return new Promise<void>((resolve, reject) => {
        server = net.createServer(handleConnection);

        server.on('error', (err: Error) => {
          log.error('CLI server error', { error: err.message });
          reject(err);
        });

        server.listen(socketPath, () => {
          // Agent process isolation (FR-4.1): the operator socket must be
          // mode 0600 so the unprivileged agentworker uid cannot connect to it
          // (it exposes raw credential ops such as get_token). Node creates the
          // socket with the process umask applied to 0777, so tighten it here.
          try {
            fs.chmodSync(socketPath, 0o600);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn('Failed to chmod CLI socket to 0600', { socketPath, error: msg });
          }
          log.info('CLI server listening', { socketPath });
          resolve();
        });
      });
    },

    async shutdown(): Promise<void> {
      if (!server) return;

      // Close the server to stop accepting new connections
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });

      // Destroy all active connections
      for (const socket of activeConnections) {
        socket.destroy();
      }
      activeConnections.clear();

      // Clean up socket file
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Already removed or doesn't exist
      }

      server = null;
      log.info('CLI server shut down');
    },
  };
}
