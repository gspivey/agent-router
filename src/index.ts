import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import cron from 'node-cron';
import { loadConfig, classifyConfigChange } from './config.js';
import type { AgentRouterConfig } from './config.js';
import { watchConfig } from './config-watch.js';
import type { ConfigWatcher } from './config-watch.js';
import { createLogger } from './log.js';
import type { Logger } from './log.js';
import { initDatabase } from './db.js';
import type { Database } from './db.js';
import { createSessionFiles } from './session-files.js';
import { createSessionManager } from './session-mgr.js';
import type { SessionBlocker, SessionManager } from './session-mgr.js';
import { createSessionOutcomeSink } from './session-outcome.js';

import { createEventQueue } from './queue.js';
import type { EventQueue, QueuedEvent } from './queue.js';
import { createApp } from './server.js';
import { createCliServer } from './cli-server.js';
import type { CliServer } from './cli-server.js';
import { createGitHubClient, createTokenResolver, resolveSessionTokenEnv } from './github.js';
import type { GitHubClient } from './github.js';
import { fireOneShotCron } from './one-shot-item.js';
import { DEFAULT_MIN_FREE_DISK_GB, skipOneShotForDisk } from './disk-preflight.js';
import { createDaemonTokenStore } from './daemon-token.js';
import { createVerifier } from './verify-session.js';
import { createKiroAdapter } from './adapters/kiro.js';
import { buildAdapterMap, refuseWorkerUid, resolveAdapterByName } from './adapter-map.js';
import { evaluateWakePolicy } from './router.js';
import {
  composeCheckRunPrompt,
  composeReviewCommentPrompt,
  composeCommandTriggerPrompt,
} from './prompt.js';
import type { CheckRunPayload, ReviewCommentPayload, IssueCommentPayload } from './prompt.js';
import { createWebApp, startWebServer } from './web-server.js';
import { createSSEBroker } from './sse-broker.js';
import type { SSEBroker } from './sse-broker.js';
import { FatalError, EventError, WakeError } from './errors.js';
import { createPendingWakeSweeper } from './pending-wake-sweeper.js';
import type { PendingWakeSweeper } from './pending-wake-sweeper.js';
import { createCheckWatchdog } from './check-watchdog.js';
import type { CheckWatchdog } from './check-watchdog.js';
import { shouldNotify, sendSessionEndNotification, sendRunStoppedNotification, sendRunHeldNotification } from './notify.js';
import { startTokenExpiryChecker, computeDaysRemaining, daysToSeverity } from './token-expiry.js';
import { createWorktreeManager, canonicalClonePath } from './worktree-manager.js';
import { checkTokenFilePermissions, checkIptablesRules, checkAgentWorkerUser } from './isolation-startup.js';
import { createAgentServer } from './agent-server.js';
import type { AgentServer } from './agent-server.js';
import { buildChildEnv, DEFAULT_CHILD_ENV_ALLOWLIST } from './acp.js';
import { resolveMcpServerCommand } from './mcp-resolver.js';
import { warnOnConflictingMcpConfig } from './mcp-config-check.js';
import { createRestartRequiredState } from './restart-required.js';
import { createConfigTokenStore } from './config-token-store.js';
import type { TokenStore } from './token-store.js';
import { credentialTokenResolver } from './token-resolver.js';
import { createReaper } from './reaper.js';
import type { Reaper } from './reaper.js';
import { createContinuousRunner } from './continuous-runner.js';
import type { ContinuousRunner } from './continuous-runner.js';
import { initTaskDatabase } from './task-db.js';
import type { TaskDatabase } from './task-db.js';
import { TaskService } from './task-service.js';
import { RepoScheduler } from './repo-scheduler.js';
import type { RepoSchedulerConfig } from './repo-scheduler.js';
import { AttemptRunner } from './attempt-runner.js';
import type { WorktreeOps, ProcessOps } from './attempt-runner.js';
import { TaskEventBroker } from './task-event-broker.js';
import { TranscriptRetentionSweeper } from './transcript-retention.js';
import { runRestartRecovery } from './task-recovery.js';

export { FatalError, EventError, WakeError };

// ---------------------------------------------------------------------------
// Resolve root directory and config path
// ---------------------------------------------------------------------------

const rootDir = process.env['AGENT_ROUTER_HOME'] ?? path.join(process.env['HOME'] ?? '.', '.agent-router');
const configPath = path.join(rootDir, 'config.json');

/** Daemon version recorded on the `daemon.started` task event (Requirement 13.4). */
const DAEMON_VERSION = '0.1.0';

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------

const cliBindPublic = process.argv.includes('--bind-public');

// ---------------------------------------------------------------------------
// Compose prompt from event payload based on event type
// ---------------------------------------------------------------------------

function composePromptFromEvent(event: QueuedEvent): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(event.payload);
  } catch {
    return null;
  }

  if (event.eventType === 'check_run') {
    return composeCheckRunPrompt(payload as CheckRunPayload);
  }
  if (event.eventType === 'pull_request_review_comment') {
    return composeReviewCommentPrompt(payload as ReviewCommentPayload);
  }
  if (event.eventType === 'issue_comment') {
    return composeCommandTriggerPrompt(payload as IssueCommentPayload);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Webhook event processor — runs for each dequeued event
// ---------------------------------------------------------------------------

function createEventProcessor(deps: {
  db: Database;
  getConfig: () => AgentRouterConfig;
  sessionMgr: SessionManager;
  log: Logger;
}): (event: QueuedEvent) => Promise<void> {
  const { db, getConfig, sessionMgr, log } = deps;

  return async (event: QueuedEvent): Promise<void> => {
    const eventLog = log.child({ event_id: event.id, event_type: event.eventType, repo: event.repo });
    const config = getConfig();

    try {
      // Run wake policy
      const decision = evaluateWakePolicy(event, db, config);
      eventLog.info('Wake policy evaluated', {
        wake: decision.wake,
        decision_code: decision.decisionCode,
        reason: decision.reason,
        pr_number: decision.prNumber,
        trust_tier: decision.trustTier,
        session_id: decision.sessionId,
        comment_author: decision.commentAuthor,
        comment_id: decision.commentId,
      });

      if (!decision.wake) {
        // On rate_limited, enqueue as a pending wake instead of dropping
        if (decision.decisionCode === 'rate_limited' && decision.deferUntil !== undefined && decision.prNumber !== undefined) {
          db.upsertPendingWake(event.repo, decision.prNumber, event.id, decision.deferUntil);
          eventLog.info('Event deferred as pending wake', {
            pr_number: decision.prNumber,
            deferred_until: decision.deferUntil,
          });
        }
        db.updateEventProcessed(event.id, false);
        return;
      }

      // Compose prompt from event payload
      const prompt = composePromptFromEvent(event);
      if (prompt === null) {
        eventLog.warn('Failed to compose prompt from event payload');
        db.updateEventProcessed(event.id, false);
        return;
      }

      // Inject prompt into the existing session
      const sessionId = decision.sessionId!;
      try {
        await sessionMgr.injectPrompt(sessionId, prompt, 'webhook');
        eventLog.info('Prompt injected into session', { session_id: sessionId, pr_number: decision.prNumber });
        db.updateEventProcessed(event.id, true);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        eventLog.warn('Failed to inject prompt — session may not be active', {
          session_id: sessionId,
          error: msg,
        });
        db.updateEventProcessed(event.id, true);
      }
    } catch (err: unknown) {
      if (err instanceof EventError) {
        eventLog.warn('Event processing error', { error: err.message });
        db.updateEventProcessed(event.id, false);
      } else if (err instanceof WakeError) {
        eventLog.error('Wake error', { error: err.message });
        db.updateEventProcessed(event.id, true);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        eventLog.error('Unexpected error processing event', { error: msg });
        db.updateEventProcessed(event.id, false);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Cron trigger handler
// ---------------------------------------------------------------------------

function setupCronJobs(deps: {
  config: AgentRouterConfig;
  getConfig: () => AgentRouterConfig;
  db: Database;
  sessionMgr: SessionManager;
  sessionFiles: ReturnType<typeof import('./session-files.js').createSessionFiles>;
  continuousRunner: ContinuousRunner;
  log: Logger;
  github: GitHubClient;
}): cron.ScheduledTask[] {
  const { config, getConfig, db, sessionMgr, sessionFiles, continuousRunner, log, github } = deps;
  const tasks: cron.ScheduledTask[] = [];

  for (const cronEntry of config.cron) {
    const state = db.getCronState(cronEntry.name);
    const paused = state !== null && state.paused;

    // getConfig() at fire time, so a hot-reloaded minFreeDiskGb reaches crons registered at startup.
    const task = cron.schedule(cronEntry.schedule, () => {
      void handleCronFire(cronEntry, getConfig(), sessionMgr, sessionFiles, continuousRunner, log, db, github);
    }, { scheduled: !paused });
    tasks.push(task);
    log.info('Cron job registered', { name: cronEntry.name, schedule: cronEntry.schedule, repo: cronEntry.repo, paused });
  }

  return tasks;
}

import { canCronRefire, isRepeatedFailure } from './cron-guard.js';

import { reconcileCronJobs } from './cron-reconcile.js';

async function handleCronFire(
  cronEntry: AgentRouterConfig['cron'][number],
  config: AgentRouterConfig,
  sessionMgr: SessionManager,
  sessionFiles: ReturnType<typeof import('./session-files.js').createSessionFiles>,
  continuousRunner: ContinuousRunner,
  log: Logger,
  db: Database,
  github: GitHubClient,
): Promise<void> {
  const cronLog = log.child({ cron_name: cronEntry.name, repo: cronEntry.repo });

  // Skip if a session for this repo is already running
  if (sessionMgr.hasActiveSessionForRepo(cronEntry.repo)) {
    cronLog.warn('Active session already exists for repo, skipping cron trigger');
    return;
  }

  // Check the repo's recent terminal sessions (newest first). A timed-out session
  // may re-fire; repeated failures require manual re-trigger.
  const recentTerminal = sessionFiles
    .listSessions()
    .filter((s) => s.repo === cronEntry.repo && s.status !== 'active')
    .sort((a, b) => (b.completed_at ?? b.created_at) - (a.completed_at ?? a.created_at));
  if (!canCronRefire(recentTerminal)) {
    const last = recentTerminal[0];
    const repeated = isRepeatedFailure(recentTerminal);
    cronLog.warn(
      repeated
        ? 'Repeated session failures, skipping cron trigger — manual re-trigger required'
        : 'Last session did not end cleanly, skipping cron trigger — manual re-trigger required',
      {
        reason: repeated ? 'repeated_failure' : 'last_session_not_clean',
        last_session_id: last?.session_id ?? null,
        last_status: last?.status ?? null,
        last_termination_reason: last?.termination_reason ?? null,
      },
    );
    return;
  }

  // Read the prompt file
  let promptContent: string;
  try {
    promptContent = fs.readFileSync(cronEntry.promptFile, 'utf-8');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    cronLog.error('Failed to read prompt file', { promptFile: cronEntry.promptFile, error: msg });
    return;
  }

  if (promptContent.trim().length === 0) {
    cronLog.warn('Prompt file is empty, skipping cron trigger', { promptFile: cronEntry.promptFile });
    return;
  }

  // Branch on continuous mode
  const repoConfig = config.repos.find((r) => `${r.owner}/${r.name}` === cronEntry.repo);

  if (repoConfig?.continuous === true) {
    // Delegate session creation to the continuous runner
    try {
      await continuousRunner.startRun(cronEntry, repoConfig, 'cron');
      db.setLastFiredAt(cronEntry.name, Math.floor(Date.now() / 1000));
      cronLog.info('Continuous run initiated', { cronName: cronEntry.name, repo: cronEntry.repo });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      cronLog.error('Continuous run failed to start', { cronName: cronEntry.name, error: msg });
      // startRun throws before any run is recorded when the ROADMAP fetch fails; a spawn failure
      // is recorded as a run stopped with 'item_failed' before it rethrows.
    }
  } else {
    // Disk preflight: a one-shot fire on a low disk is skipped and logged (continuous-mode-papercuts-w3 1.1).
    if (skipOneShotForDisk({
      dir: config.reaper.agentRunsDir,
      minFreeDiskGb: config.minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB,
      statfs: fs.statfsSync,
      log: cronLog,
      repo: cronEntry.repo,
    })) {
      return;
    }

    // One-shot path: the daemon picks the first open ROADMAP item and names it in the prompt
    // and in meta.item (papercuts W2 task 11.1, design C12).
    try {
      const sessionId = await fireOneShotCron({
        github,
        sessionMgr,
        log: cronLog,
        repo: cronEntry.repo,
        promptContent,
        markFired: () => db.setLastFiredAt(cronEntry.name, Math.floor(Date.now() / 1000)),
        roadmapPath: repoConfig?.roadmapPath,
        baseBranch: repoConfig?.baseBranch,
        sessions: sessionFiles.listSessions(),
      });
      if (sessionId !== null) {
        cronLog.info('Cron session created', { session_id: sessionId, promptFile: cronEntry.promptFile });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      cronLog.error('Failed to create cron session', { error: msg });
    }
  }
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

interface DaemonState {
  httpServer: ServerType | null;
  webServer: ServerType | null;
  sseBroker: SSEBroker | null;
  cliServer: CliServer | null;
  agentServer: AgentServer | null;
  globalQueue: EventQueue | null;
  pendingWakeSweeper: PendingWakeSweeper | null;
  checkWatchdog: CheckWatchdog | null;
  tokenExpiryChecker: { stop: () => void } | null;
  configWatcher: ConfigWatcher | null;
  credentialTokenStore: TokenStore | null;
  sessionMgr: SessionManager | null;
  continuousRunner: ContinuousRunner | null;
  db: Database | null;
  taskEventBroker: TaskEventBroker | null;
  transcriptSweeper: TranscriptRetentionSweeper | null;
  log: Logger;
  cronTasks: cron.ScheduledTask[];
  shuttingDown: boolean;
  shuttingDownRef: { value: boolean };
}

function installShutdownHandlers(state: DaemonState): void {
  let shutdownInProgress = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shutdownInProgress) {
      // Second signal — immediate exit
      state.log.warn('Second signal received, forcing immediate exit', { signal });

      // SIGKILL active sessions if possible
      if (state.sessionMgr) {
        try {
          await state.sessionMgr.shutdown();
        } catch {
          // Best effort
        }
      }

      process.exit(130);
    }

    shutdownInProgress = true;
    state.shuttingDown = true;
    state.shuttingDownRef.value = true;
    state.log.info('Shutdown initiated', { signal });

    try {
      // 1. Stop cron jobs
      for (const task of state.cronTasks) {
        task.stop();
      }
      state.log.info('Cron jobs stopped');

      // 1b. Stop pending wake sweeper
      if (state.pendingWakeSweeper) {
        state.pendingWakeSweeper.stop();
        state.log.info('Pending wake sweeper stopped');
      }

      // 1b2. Stop check watchdog
      if (state.checkWatchdog) {
        state.checkWatchdog.stop();
        state.log.info('Check watchdog stopped');
      }

      // 1c. Stop token expiry checker
      if (state.tokenExpiryChecker) {
        state.tokenExpiryChecker.stop();
        state.log.info('Token expiry checker stopped');
      }

      // 1d. Close config watcher
      if (state.configWatcher) {
        state.configWatcher.close();
        state.log.info('Config watcher closed');
      }

      // 1e. Stop credential token store watching
      if (state.credentialTokenStore) {
        state.credentialTokenStore.stopWatching();
        state.log.info('Credential token store watcher stopped');
      }

      // 2. Stop HTTP webhook server (stop accepting new webhooks, 5s drain)
      if (state.httpServer) {
        await new Promise<void>((resolve) => {
          state.httpServer!.close(() => resolve());
          setTimeout(() => resolve(), 5000);
        });
        state.log.info('HTTP server stopped');
      }

      // 3. shuttingDown flag already set above — web write endpoints return 503;
      //    web reads + SSE still served during drain

      // 4. Close CLI server socket
      if (state.cliServer) {
        await state.cliServer.shutdown();
        state.log.info('CLI server stopped');
      }

      // 4b. Close agent server socket
      if (state.agentServer) {
        await state.agentServer.shutdown();
        state.log.info('Agent server stopped');
      }

      // 5. Wait up to 30s for in-flight events on the global queue
      if (state.globalQueue) {
        await state.globalQueue.shutdown(30);
        state.log.info('Event queue drained');
      }

      // 6. Shutdown session manager (drain busy sessions, then terminate)
      if (state.sessionMgr) {
        // Shut down the continuous runner first so it doesn't spawn new sessions
        // while the session manager is draining.
        if (state.continuousRunner) {
          // Stop new starts synchronously, then abort sessions still starting so
          // the runner's in-flight continuation (a pending createSession) settles.
          state.continuousRunner.beginShutdown();
          await state.sessionMgr.abortStartingSessions();
          await state.continuousRunner.shutdown();
          state.log.info('Continuous runner shut down');
        }
        await state.sessionMgr.shutdown();
        state.log.info('Session manager shut down');
      }

      // 6b. Stop the transcript retention sweeper and the task event broker
      if (state.transcriptSweeper) {
        state.transcriptSweeper.stop();
        state.log.info('Transcript retention sweeper stopped');
      }
      if (state.taskEventBroker) {
        state.taskEventBroker.shutdown();
        state.log.info('Task event broker shut down');
      }

      // 7. Close SSE broker and web server listener (5s drain for SSE connections)
      if (state.sseBroker) {
        state.sseBroker.shutdown();
        state.log.info('SSE broker shut down');
      }
      if (state.webServer) {
        await new Promise<void>((resolve) => {
          state.webServer!.close(() => resolve());
          setTimeout(() => resolve(), 5000);
        });
        state.log.info('Web server stopped');
      }

      // 8. WAL checkpoint and close database
      if (state.db) {
        await state.db.shutdown();
        state.log.info('Database shut down');
      }

      state.log.info('Shutdown complete');
      process.exit(0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      state.log.error('Error during shutdown', { error: msg });
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
}

// ---------------------------------------------------------------------------
// Main startup
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // ---- Task 19.1a: Foundation startup ----

  // Load config
  let config = loadConfig(configPath);
  const configHolder = { current: config };
  const startupConfig = config;
  const restartRequiredState = createRestartRequiredState();

  // Init logger
  const log = createLogger({
    secrets: [config.webhookSecret],
  });
  log.info('Config loaded', { port: config.port, repos: config.repos.length, cron: config.cron.length });

  // ---- Agent process isolation startup checks (item 86, FR-3.2 / FR-7.4) ----
  // Advisory, non-fatal, and run in both modes: warn if the daemon's secret
  // files are group/other-readable, and warn if the agentworker iptables rules
  // are not present on disk. The mode banner itself is logged below once the
  // worktree manager is wired. These never throw.
  checkTokenFilePermissions(rootDir, log);
  checkIptablesRules(log);
  // FR-5: warn when uid isolation is configured but the agentworker account
  // was never provisioned (setup script not run) — the spawn path is inert.
  checkAgentWorkerUser(config.useWorkerUid ?? false, log);

  // Init database (WAL mode enabled inside initDatabase)
  const dbPath = path.join(rootDir, 'agent-router.db');
  const db = initDatabase(dbPath);
  log.info('Database initialized', { dbPath });

  // Mark stale events (older than 5 minutes)
  db.markStaleEvents(300);
  log.info('Stale events marked');

  // Prune outbound comments older than 7 days
  const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
  db.pruneOutboundComments(SEVEN_DAYS_SECONDS);
  log.info('Outbound comments pruned');

  // ---- Task layer (task-attempt-outcome) ----
  // Share the open better-sqlite3 handle so the task tables live in the same DB
  // (WAL mode already set by initDatabase).
  const taskDb: TaskDatabase = initTaskDatabase(db.raw());
  log.info('Task database initialized');

  const configuredRepoSet = new Set(config.repos.map((r) => `${r.owner}/${r.name}`));

  // Per-repo scheduler config resolved from RepoConfig (concurrency + breaker).
  const schedulerConfigFor = (repo: string): RepoSchedulerConfig | undefined => {
    const rc = configHolder.current.repos.find((r) => `${r.owner}/${r.name}` === repo);
    if (rc === undefined) return undefined;
    const cfg: RepoSchedulerConfig = {};
    if (rc.concurrency !== undefined) cfg.concurrency = rc.concurrency;
    if (rc.circuitBreaker !== undefined) {
      cfg.failureThreshold = rc.circuitBreaker.failureThreshold;
      cfg.timeoutSeconds = rc.circuitBreaker.timeoutSeconds;
    }
    return cfg;
  };

  // The attempt-spawn orchestration (worktree creation + agent spawn) lands in a
  // later roadmap item. Until then the task layer is wired for submission,
  // observation, cancel, and restart recovery; the scheduler's starter is a
  // no-op (tasks remain queued) and the git/process effects are inert.
  const taskWorktreeOps: WorktreeOps = {
    add: async () => {},
    remove: async () => {},
    headSha: async () => '',
    hasDiff: async () => false,
    remoteBranchMatchesHead: async () => null,
    clearOutcomeFile: async () => {},
    readOutcomeFile: async () => null,
  };
  const taskProcessOps: ProcessOps = {
    killProcessGroup: async () => {},
  };

  const taskEventBroker = new TaskEventBroker({ db: taskDb });
  const repoScheduler = new RepoScheduler({
    db: taskDb,
    log,
    startAttempt: async () => false,
    configFor: schedulerConfigFor,
  });
  const attemptRunner = new AttemptRunner({
    db: taskDb,
    scheduler: repoScheduler,
    log,
    worktree: taskWorktreeOps,
    process: taskProcessOps,
  });
  const taskService = new TaskService({
    db: taskDb,
    scheduler: repoScheduler,
    configuredRepos: configuredRepoSet,
  });

  // Restart recovery: mark running attempts interrupted, sweep stranded running
  // tasks, emit daemon.started. Runs before the web server accepts traffic.
  await runRestartRecovery({
    db: taskDb,
    attemptRunner,
    broker: taskEventBroker,
    log,
    version: DAEMON_VERSION,
  });

  // Two-phase transcript retention sweeper (independent of the reaper TTL).
  const transcriptSweeper = new TranscriptRetentionSweeper({
    db: taskDb,
    log,
    config: {
      archiveGraceMinutes: config.taskTranscript.archiveGraceMinutes,
      retentionDays: config.taskTranscript.retentionDays,
      sweepIntervalMinutes: config.taskTranscript.sweepIntervalMinutes,
    },
  });
  transcriptSweeper.start();
  log.info('Transcript retention sweeper started', {
    archiveGraceMinutes: config.taskTranscript.archiveGraceMinutes,
    retentionDays: config.taskTranscript.retentionDays,
  });

  // ---- Credential Token_Store startup ----

  // Project PATs have ONE source: config `repos[].token` (ENV: references into
  // the daemon's environment file). The credential store is derived from it, so
  // the agent-socket relays, webhook status comments and `tokens status` use the
  // same per-repo token the session spawn path injects. tokens.json is not read.
  const credentialTokenStore = createConfigTokenStore(() => config.repos);

  // Repos without a token fail closed for push_branch / pr_create / pr_view.
  const reposWithoutToken = config.repos
    .filter((r) => typeof r.token !== 'string' || r.token.length === 0)
    .map((r) => `${r.owner}/${r.name}`);
  // MCP credential mode serves every session's PAT from this store, so every
  // configured repo needs its own token (replaces the old "tokens.json required").
  if (config.credentialMode === 'mcp' && reposWithoutToken.length > 0) {
    throw new FatalError(
      `credentialMode "mcp" requires a token for every configured repo (config.json repos[].token); ` +
      `missing: ${reposWithoutToken.join(', ')}. Add the tokens or set credentialMode to "env".`,
    );
  }
  if (reposWithoutToken.length > 0) {
    log.warn('Repos without a configured token: agent push/PR operations will fail closed', {
      repos: reposWithoutToken,
    });
  }
  if (fs.existsSync(path.join(rootDir, 'tokens.json'))) {
    log.warn('tokens.json is ignored — project PATs come from config repos[].token only', {
      path: path.join(rootDir, 'tokens.json'),
    });
  }

  // SIGHUP re-derives the store from the current config.
  process.on('SIGHUP', () => {
    log.info('SIGHUP received — reloading token store');
    credentialTokenStore.reload();
  });
  log.info('Credential token store initialized from config', {
    repos: credentialTokenStore.getTokenMap().repoIndex.size,
  });

  // ---- Task 19.1b: Session infrastructure startup ----

  // Create session files root
  const sessionFiles = createSessionFiles(rootDir, log);
  log.info('Session files root created', { rootDir });

  // Daemon hook token — generated on every start, written to $rootDir/daemon-token.
  // Adapters and hand-installed Kiro hooks read it from disk at fire time.
  const tokenStore = createDaemonTokenStore({ rootDir, log });

  // GitHub client + verifySession + agent adapter.
  // The GitHub client is wired in for the verifier (which checks PR state)
  // and for the merge_pr MCP tool. The verifier is the single terminal-state
  // authority for every trigger path (HTTP /hooks/event, ACP fallback,
  // complete_session MCP call). The adapter abstracts the agent harness —
  // today only Kiro; future adapters slot in here.
  const perRepoTokens: Record<string, string> = {};
  for (const r of config.repos) {
    if (r.token !== undefined) perRepoTokens[`${r.owner}/${r.name}`] = r.token;
  }
  const resolverCfg: Parameters<typeof createTokenResolver>[0] = {
    perRepoTokens,
    envFallback: true,
  };
  if (config.defaultGithubToken !== undefined) {
    resolverCfg.defaultToken = config.defaultGithubToken;
  }
  let tokenResolver = createTokenResolver(resolverCfg);
  const github = createGitHubClient({ tokenResolver: (o, r) => tokenResolver(o, r) });
  // The verifier is built before the session manager, so the merge callback is
  // late-bound: it reads `sessionMgr` only when a verify fires, after startup.
  const verifySession = createVerifier({
    sessionFiles,
    github,
    log,
    onVerifiedMerged: (sessionId: string) => sessionMgr.handleVerifiedMerged(sessionId),
  });
  log.info('Verification core initialized');

  const adapter = createKiroAdapter({ kiroPath: config.kiroPath, log });
  log.info('Agent adapter initialized', { adapter: adapter.name });

  // Build per-repo adapter map (repos with adapter.type "claude-code" get their own instance)
  const adapterMapHolder = { current: buildAdapterMap(config.repos, adapter, log) };
  for (const [slug, a] of adapterMapHolder.current) {
    if (a.name !== 'kiro') {
      log.info('Per-repo adapter override', { repo: slug, adapter: a.name });
    }
  }

  const worktreeManager = createWorktreeManager({
    rootDir,
    log,
    ...(config.worktreeBase !== undefined ? { worktreeBase: config.worktreeBase } : {}),
    useWorkerUid: config.useWorkerUid ?? false,
    tokenResolver: credentialTokenResolver(credentialTokenStore),
  });
  log.info('Worktree manager initialized', { rootDir, useWorkerUid: config.useWorkerUid ?? false });

  // Agent process isolation (FR-2 / FR-7): startup log of the mode.
  log.info('Process isolation config', { useWorkerUid: config.useWorkerUid ?? false });

  // Resolve the agent-only socket path. When the isolation substrate was never
  // installed (useWorkerUid false), fall back to <rootDir>/agent.sock so the
  // agent server still starts (NFR-4.3).
  const agentSocketPath = config.agentSocketPath ?? path.join(rootDir, 'agent.sock');

  // ---- MCP per-session wiring resolution (must precede createSessionManager) ----
  // The daemon socket path is computed once here (before the session manager)
  // and reused verbatim by the CLI server later — a single source of truth.
  const socketPath = path.join(rootDir, 'sock');

  // Resolve the MCP server launch command/args relative to the daemon's own
  // module directory (works under tsx dev and compiled node). Returns undefined
  // if the entry point is absent — sessions then run without MCP tools.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerCommand = resolveMcpServerCommand(moduleDir, import.meta.resolve);
  if (mcpServerCommand === undefined) {
    log.warn('MCP server entry point not found; per-session MCP wiring disabled', { moduleDir });
  }

  // Forward env variables mcp-server.ts reads beyond the two required ones so
  // the per-session MCP server uses the same GitHub API base as the daemon.
  const mcpExtraEnv: Array<{ name: string; value: string }> = [];
  const githubApiBase = process.env['GITHUB_API_BASE_URL'];
  if (githubApiBase !== undefined && githubApiBase !== '') {
    mcpExtraEnv.push({ name: 'GITHUB_API_BASE_URL', value: githubApiBase });
  }

  // Warn operators who previously ran install-mcp-config.sh: the global
  // ~/.kiro/settings/mcp.json agent-router entry is now redundant and conflicts
  // with per-session wiring.
  warnOnConflictingMcpConfig(os.homedir(), log);

  // Create reaper (single instance — uses late-binding closure for isActive
  // so it can reference sessionMgr which is created below)
  let reaper: Reaper | undefined;
  let sessionMgr: SessionManager & SessionBlocker;

  if (config.reaper.enabled) {
    reaper = createReaper({
      config: config.reaper,
      sessionFiles,
      isActive: (id: string) => sessionMgr.getActiveSession(id) !== null,
      log,
    });
  }

  // Forward-reference for continuous runner: sessionMgr needs onSessionEnded which
  // calls continuousRunner, but continuousRunner needs sessionMgr. Solve with a
  // let variable assigned after both are created.
  let continuousRunner: ContinuousRunner;

  sessionMgr = createSessionManager({
    db,
    sessionFiles,
    tokenStore: credentialTokenStore,
    credentialMode: config.credentialMode,
    daemonSocket: socketPath,
    ...(mcpServerCommand !== undefined ? { mcpServerCommand } : {}),
    extraEnv: mcpExtraEnv,
    useWorkerUid: config.useWorkerUid ?? false,
    agentSocketPath,
    agentRunsDir: config.reaper.agentRunsDir,
    adapterNameFor: (repo: string | undefined) =>
      (repo ? (adapterMapHolder.current.get(repo) ?? adapter) : adapter).name,
    acpSpawner: (
      sessionId: string,
      repo?: string,
      isolation?: import('./session-mgr.js').IsolationSpawnInfo,
      adapterName?: string,
    ) => {
      const tokenEnv = resolveSessionTokenEnv(repo, tokenResolver);
      if (repo !== undefined && tokenEnv['GITHUB_TOKEN'] === undefined) {
        log.warn('No GitHub token resolved for session repo; child inherits daemon env', { repo });
      }
      const overrides: Record<string, string> = { ...tokenEnv };
      // Create an isolated worktree for repo-bound sessions
      if (repo !== undefined) {
        try {
          const workdir = worktreeManager.ensureWorktree(repo, sessionId);
          overrides['WORKDIR'] = workdir;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('Failed to create worktree; session proceeds without WORKDIR', { repo, sessionId, error: msg });
        }
      }
      const allowlist = configHolder.current.childEnvAllowlist
        ? [...DEFAULT_CHILD_ENV_ALLOWLIST, ...configHolder.current.childEnvAllowlist]
        : undefined;
      const env = buildChildEnv(process.env as Record<string, string | undefined>, overrides, allowlist);
      const useWorker = isolation?.useWorkerUid ?? false;
      // Agent process isolation (FR-3.3): withhold GITHUB_TOKEN from the child
      // when running under the agentworker uid. The adapter also strips it, but
      // removing it here keeps it out of buildChildEnv's output entirely.
      if (useWorker && env['GITHUB_TOKEN'] !== undefined) {
        log.warn('useWorkerUid: removing GITHUB_TOKEN from agent child env', { repo });
        delete env['GITHUB_TOKEN'];
      }
      const repoAdapter = repo ? adapterMapHolder.current.get(repo) : undefined;
      // A session that recorded its adapter (meta.adapter) is rebuilt with that
      // adapter; a session without one resolves by repo as before.
      const adapterForRepo =
        adapterName !== undefined
          ? resolveAdapterByName(adapterName, repoAdapter, adapter, log, sessionId)
          : (repoAdapter ?? adapter);
      // Agent process isolation (FR-2.3, 3.10): claude-code and opencode have no
      // uid-drop path, so useWorkerUid would silently run them as the daemon user.
      refuseWorkerUid(adapterForRepo, useWorker, repo, log);
      return adapterForRepo.spawn({
        sessionId,
        env,
        useWorkerUid: useWorker,
        ...(isolation?.capToken !== undefined ? { capToken: isolation.capToken } : {}),
        agentSocketPath: isolation?.agentSocketPath ?? agentSocketPath,
      });
    },
    log,
    sessionTimeout: config.sessionTimeout,
    shutdownDrainSeconds: config.shutdownDrainSeconds,
    github,
    verify: verifySession,
    worktreeManager,
    onSessionEnd: (sessionId: string) => {
      const meta = sessionFiles.readMeta(sessionId);
      if (shouldNotify(config.notifyOnSessionEnd, meta.termination_reason)) {
        void sendSessionEndNotification({ config: config.notifyOnSessionEnd!, meta, log });
      }
    },
    onSessionEnded: (sessionId: string, repo: string | undefined, reason: string) => {
      // Forward to continuous runner (assigned after this call, but closured)
      continuousRunner.notifySessionEnded(sessionId, repo, reason);
    },
    ...(reaper !== undefined ? { reaper } : {}),
    installHooksForSession: async (sessionId: string) => {
      // Install adapter hooks after session creation if the adapter supports them.
      // We use the default adapter's capabilities as the check; per-repo overrides
      // also call installHooks but via the same adapter instance (their capabilities
      // are identical today). The daemonUrl uses config.port (HTTP server); the
      // bearer token is read from the DaemonTokenStore at call time so the hook
      // script's embedded path is correct even after a daemon restart.
      const caps = adapter.capabilities();
      if (caps.events.includes('tool.post') || caps.events.includes('session.end')) {
        const daemonUrl = `http://127.0.0.1:${config.port}`;
        const bearerToken = tokenStore.read();
        await adapter.installHooks({ sessionId, daemonUrl, bearerToken });
      }
    },
  });
  log.info('Session manager initialized');

  // Create the continuous runner now that sessionMgr exists
  continuousRunner = createContinuousRunner({
    // Read at call time so hot-reloaded repo config (P2.67b) reaches the runner.
    getConfig: () => configHolder.current,
    sessionMgr,
    sessionFiles,
    github,
    log,
    // Read at call time so hot-reloaded notifyOnSessionEnd applies. Not filtered by shouldNotify.
    notify: (repo, stopReason, lastSessionId) => {
      const notifyConfig = configHolder.current.notifyOnSessionEnd;
      if (notifyConfig === undefined) return;
      void sendRunStoppedNotification({ config: notifyConfig, repo, stopReason, lastSessionId, log });
    },
    // Read at call time: a disk hold notifies once through the same relay as a stop (papercuts W3 2.1).
    notifyHold: (repo, hold) => {
      const notifyConfig = configHolder.current.notifyOnSessionEnd;
      if (notifyConfig === undefined) return;
      void sendRunHeldNotification({
        config: notifyConfig,
        repo,
        availableGb: hold.availableGb,
        thresholdGb: hold.thresholdGb,
        ...(hold.error !== undefined ? { error: hold.error } : {}),
        log,
      });
    },
  });
  log.info('Continuous runner initialized');

  // ---- Agent-only socket (agent process isolation, FR-4) ----
  // Always start the agent server (both modes): the per-session MCP relay uses
  // it in either mode; useWorkerUid only changes the uid the agent runs as.
  const agentServer: AgentServer = createAgentServer({
    socketPath: agentSocketPath,
    sessionMgr,
    github,
    // Agent-socket PAT source: credential token store ONLY, no env fallback —
    // a repo with no stored project token fails closed (security-isolation-fix
    // FR-2). The daemon's envFallback `tokenResolver` is intentionally NOT used
    // here (it remains in use for the `github` client and the per-session
    // spawn env below).
    tokenResolver: credentialTokenResolver(credentialTokenStore),
    log,
    db,
    sessionFiles,
    reportOutcomeSink: createSessionOutcomeSink({ sessionMgr, sessionFiles, log }),
    worktreeBase: config.worktreeBase ?? path.join(rootDir, 'worktrees'),
    useWorkerUid: config.useWorkerUid ?? false,
    bareClonePathFor: (repo: string) => {
      const slash = repo.indexOf('/');
      if (slash < 1 || slash === repo.length - 1) return undefined;
      return canonicalClonePath(rootDir, repo.slice(0, slash), repo.slice(slash + 1));
    },
    ...(config.githubForwardAllowList !== undefined ? { allowList: config.githubForwardAllowList } : {}),
  });
  await agentServer.start();
  log.info('Agent server initialized', { socketPath: agentSocketPath });

  // Start the reaper now that session manager is ready
  if (reaper !== undefined) {
    reaper.start();
    log.info('Session reaper initialized', {
      gracePeriodMinutes: config.reaper.gracePeriodMinutes,
      retentionDays: config.reaper.retentionDays,
      sweepIntervalMinutes: config.reaper.sweepIntervalMinutes,
    });
  }

  // Attempt to resume sessions that were active before last shutdown
  const resumeResult = await sessionMgr.resumeSessions();
  if (resumeResult.resumed > 0 || resumeResult.terminated > 0) {
    log.info('Session resumption complete', {
      resumed: resumeResult.resumed,
      terminated: resumeResult.terminated,
    });
  }

  // Create global event queue for webhook processing
  const globalQueue = createEventQueue();

  // Wire event processor
  const processEvent = createEventProcessor({ db, getConfig: () => configHolder.current, sessionMgr, log });
  globalQueue.startWorker(processEvent);
  log.info('Event queue worker started');

  // Start pending wake sweeper (checks every 5 seconds for due deferred wakes)
  const pendingWakeSweeper = createPendingWakeSweeper({ db, sessionMgr, config, log });
  pendingWakeSweeper.start(5000);
  log.info('Pending wake sweeper started');

  // Start check watchdog (polls PR check status every 30s to nudge waiting sessions)
  const checkWatchdog = createCheckWatchdog({ github, sessionMgr, sessionFiles, log });
  checkWatchdog.start(30_000);
  log.info('Check watchdog started');

  // Start token expiry checker if configured
  let tokenExpiryChecker: { stop: () => void } | null = null;
  if (config.tokenExpiresAt !== undefined) {
    const expiryDeps: Parameters<typeof startTokenExpiryChecker>[0] = {
      tokenExpiresAt: config.tokenExpiresAt,
      log,
    };
    if (config.notifyOnSessionEnd !== undefined) {
      expiryDeps.notifyConfig = config.notifyOnSessionEnd;
    }
    tokenExpiryChecker = startTokenExpiryChecker(expiryDeps);
    log.info('Token expiry checker started', { expires_at: config.tokenExpiresAt });
  }

  // ---- Task 19.1c: Server surfaces startup ----

  // Create and bind Hono HTTP server (now also serves /hooks/event)
  const app = createApp({
    webhookSecret: config.webhookSecret,
    repos: config.repos,
    db,
    enqueue: (event: QueuedEvent) => { globalQueue.enqueue(event); },
    log,
    tokenStore,
    verifySession,
    credentialTokenStore,
    health: {
      startedAtMs: Date.now(),
      activeSessionCount: () =>
        sessionFiles.listSessions().filter((s) => s.status === 'active').length,
      checkDb: () => {
        try {
          db.markStaleEvents(0);
          return true;
        } catch {
          return false;
        }
      },
      restartRequired: () => restartRequiredState.get(),
      ciHealth: () => checkWatchdog.getCiHealth(),
    },
  });

  const httpServer = serve({
    fetch: app.fetch,
    port: config.port,
  });
  log.info('HTTP server listening', { port: config.port });

  // ---- Task 19.3: Register cron jobs ----
  let cronTasks = setupCronJobs({ config, getConfig: () => configHolder.current, db, sessionMgr, sessionFiles, continuousRunner, log, github });

  // Start CLI IPC server on Unix socket (reuses the single socketPath computed
  // before the session manager — no second, divergent computation).
  const cliServer = createCliServer({
    socketPath,
    sessionMgr,
    sessionFiles,
    log,
    db,
    cronTasks,
    cronEntries: config.cron,
    tokenStore: credentialTokenStore,
    agentRunsDir: config.reaper.agentRunsDir,
    continuousRunner,
    getConfig: () => configHolder.current,
    blockedReleaseWriter: sessionFiles,
  });
  await cliServer.start();
  log.info('CLI IPC server listening', { socketPath });

  // ---- Web control plane startup ----

  // CLI --bind-public flag takes precedence over config.bindPublic
  const effectiveConfig = cliBindPublic
    ? { ...config, bindPublic: true }
    : config;

  const sseBroker = createSSEBroker({ sessionFiles, rootDir, log });

  const shuttingDownRef = { value: false };

  // Build the token-expiry getter if tokenExpiresAt is configured.
  // Returns null when expiry is > 14 days away so the SPA shows no banner.
  const tokenExpiryGetter = effectiveConfig.tokenExpiresAt !== undefined
    ? (() => {
        const expiresAt = effectiveConfig.tokenExpiresAt;
        return () => {
          const days = computeDaysRemaining(new Date(), new Date(expiresAt));
          const severity = daysToSeverity(days);
          if (severity === 'ok') return null;
          return { days_remaining: days, severity, expires_at: expiresAt };
        };
      })()
    : undefined;

  const webApp = createWebApp({
    sessionMgr,
    sessionFiles,
    sseBroker,
    tokenStore,
    log,
    rootDir,
    config: effectiveConfig,
    shuttingDown: () => shuttingDownRef.value,
    credentialTokenStore,
    db,
    restartRequired: () => restartRequiredState.get(),
    ...(tokenExpiryGetter !== undefined ? { tokenExpiry: tokenExpiryGetter } : {}),
    continuousRuns: () => continuousRunner.listRuns(),
    v1: {
      taskService,
      scheduler: repoScheduler,
      eventBroker: taskEventBroker,
      db: taskDb,
      attemptRunner,
      configuredRepos: configuredRepoSet,
      transcript: {
        graceMs: config.taskTranscript.archiveGraceMinutes * 60_000,
        ttlMs: config.taskTranscript.retentionDays * 24 * 60 * 60_000,
      },
    },
  });

  const webServer = startWebServer(webApp, effectiveConfig, log);

  // ---- Config hot-reload ----
  const configWatcher = watchConfig(configPath, (next) => {
    const old = configHolder.current;
    const changes = classifyConfigChange(old, next);

    // Update restart-required condition against startup config
    restartRequiredState.update(startupConfig, next);

    if (changes.restartRequired.length > 0) {
      const condition = restartRequiredState.get();
      log.warn('Config reload: restart-required fields changed (ignored until restart)', {
        fields: changes.restartRequired,
        since: condition?.since ? new Date(condition.since).toISOString() : undefined,
      });
    }

    if (changes.reloadable.length === 0 && changes.restartRequired.length === 0) {
      return; // No changes
    }

    // Rebuild token resolver
    const nextPerRepo: Record<string, string> = {};
    for (const r of next.repos) {
      if (r.token !== undefined) nextPerRepo[`${r.owner}/${r.name}`] = r.token;
    }
    const nextResolverCfg: Parameters<typeof createTokenResolver>[0] = {
      perRepoTokens: nextPerRepo,
      envFallback: true,
    };
    if (next.defaultGithubToken !== undefined) {
      nextResolverCfg.defaultToken = next.defaultGithubToken;
    }
    tokenResolver = createTokenResolver(nextResolverCfg);

    // Reconcile cron jobs
    cronTasks = reconcileCronJobs({
      oldTasks: cronTasks,
      oldCron: old.cron,
      nextCron: next.cron,
      db,
      sessionMgr,
      sessionFiles,
      log,
      handleCronFire: (entry) => { void handleCronFire(entry, configHolder.current, sessionMgr, sessionFiles, continuousRunner, log, db, github); },
    });

    // Rebuild adapter map (new sessions pick up adapter changes; active sessions unaffected)
    adapterMapHolder.current = buildAdapterMap(next.repos, adapter, log);

    // Update config holder
    configHolder.current = next;
    config = next;

    // Re-derive project PATs from the new config (rotated tokens take effect).
    if (credentialTokenStore.reload()) {
      log.info('Credential token store reloaded from config');
    }

    log.info('Config reloaded', { reloadable: changes.reloadable, restartRequired: changes.restartRequired });
  }, (err) => {
    log.error('Config reload failed (retaining previous config)', { error: err.message });
  });
  log.info('Config watcher started', { configPath });

  // ---- Task 19.4: Install graceful shutdown handlers ----
  const state: DaemonState = {
    httpServer,
    webServer,
    sseBroker,
    cliServer,
    agentServer,
    globalQueue,
    pendingWakeSweeper,
    checkWatchdog,
    tokenExpiryChecker,
    configWatcher,
    credentialTokenStore,
    sessionMgr,
    continuousRunner,
    db,
    taskEventBroker,
    transcriptSweeper,
    log,
    cronTasks,
    shuttingDown: false,
    shuttingDownRef,
  };
  installShutdownHandlers(state);

  log.info('Daemon started', { port: config.port, rootDir });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

main().catch((err: unknown) => {
  if (err instanceof FatalError) {
    process.stderr.write(`FatalError: ${err.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
