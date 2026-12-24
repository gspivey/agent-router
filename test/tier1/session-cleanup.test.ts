/**
 * Tier 1 tests: build-output cleanup at each session end path (continuous-mode-papercuts-w3
 * task 5.1, design C3).
 *
 * Real session manager, real session files, a fake ACP client whose kill and exit the test
 * controls, and a recording buildCleanup double. No daemon, no network, no real agent.
 * Timeouts are a few milliseconds so the real timers fire.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';
import type { BuildCleanupDeps } from '../../src/build-cleanup.js';

/** Inactivity, lifetime and grace durations in minutes/seconds, small enough for real timers. */
const TINY_MINUTES = 0.0005; // 30 ms
const TINY_GRACE_S = 0.01; // 10 ms

interface FakeClient {
  acp: ACPClient;
  /** Resolve the subprocess exit (the agent process ended by itself). */
  exit: () => void;
}

interface Harness {
  mgr: SessionManager;
  sf: SessionFiles;
  ends: string[];
  cleanups: BuildCleanupDeps[];
  clients: FakeClient[];
  logs: string[];
  /** Count of sendPrompt calls on every fake client (a turn in flight makes a session busy). */
  sentPrompts: { count: number };
}

/** Fault and timing switches of a fake client; the test flips them while the daemon runs. */
interface FakeHooks {
  /** When it returns true, sendPrompt never resolves, so the session stays busy. */
  hangPrompts?: () => boolean;
  /** When it returns true, session/load rejects. */
  loadFails?: () => boolean;
  onPrompt?: () => void;
}

let rootDir: string;
let db: Database;
let managers: SessionManager[];

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-cleanup-tier1-'));
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  managers = [];
});

afterEach(async () => {
  for (const m of managers) {
    await m.shutdown();
  }
  db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function createFakeClient(kill: () => Promise<void>, hooks: FakeHooks = {}): FakeClient {
  let resolveEnded!: () => void;
  const sessionEnded = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  const never: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  const acp: ACPClient = {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('fake-kiro-session'),
    newSessionWithPrompt: () => Promise.resolve('fake-kiro-session'),
    loadSession: () =>
      hooks.loadFails?.() === true ? Promise.reject(new Error('session/load failed')) : Promise.resolve(),
    sendPrompt: () => {
      hooks.onPrompt?.();
      return hooks.hangPrompts?.() === true ? new Promise<void>(() => {}) : Promise.resolve();
    },
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return never; } } as AsyncIterable<ACPNotification>,
    sessionEnded,
    close: () => Promise.resolve(),
    kill,
  } satisfies ACPClient;
  return {
    acp,
    exit: () => resolveEnded(),
  };
}

function build(opts: {
  inactivityMinutes?: number;
  maxLifetimeMinutes?: number;
  graceSeconds?: number;
  /** Replaces the default immediate kill of each fake client. */
  kill?: () => Promise<void>;
  /** Replaces the default buildCleanup double (which records and resolves). */
  buildCleanup?: (deps: BuildCleanupDeps) => Promise<string[]>;
  /** Wraps the session files, for fault injection. */
  wrapFiles?: (sf: SessionFiles) => SessionFiles;
  /** Makes sendPrompt hang while it returns true (the session stays busy). */
  hangPrompts?: () => boolean;
  /** Makes session/load reject while it returns true. */
  loadFails?: () => boolean;
  /** Drain budget of shutdown(); 0 makes a busy session force-killed at once. */
  shutdownDrainSeconds?: number;
}): Harness {
  const logs: string[] = [];
  const log = createLogger({ level: 'debug', output: (line: string) => { logs.push(line); } });
  const baseSf = createSessionFiles(rootDir);
  const sf = opts.wrapFiles ? opts.wrapFiles(baseSf) : baseSf;
  const ends: string[] = [];
  const cleanups: BuildCleanupDeps[] = [];
  const clients: FakeClient[] = [];
  const sentPrompts = { count: 0 };
  const hooks: FakeHooks = {
    ...(opts.hangPrompts !== undefined ? { hangPrompts: opts.hangPrompts } : {}),
    ...(opts.loadFails !== undefined ? { loadFails: opts.loadFails } : {}),
    onPrompt: () => { sentPrompts.count++; },
  };
  const buildCleanup =
    opts.buildCleanup ??
    (async (deps: BuildCleanupDeps): Promise<string[]> => {
      cleanups.push(deps);
      return [];
    });
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    acpSpawner: () => {
      const client = createFakeClient(opts.kill ?? (() => Promise.resolve()), hooks);
      clients.push(client);
      return client.acp;
    },
    log,
    sessionTimeout: {
      inactivityMinutes: opts.inactivityMinutes ?? TINY_MINUTES,
      maxLifetimeMinutes: opts.maxLifetimeMinutes ?? 60,
      gracePeriodAfterMergeSeconds: opts.graceSeconds ?? TINY_GRACE_S,
    },
    onSessionEnd: (sessionId: string) => { ends.push(sessionId); },
    agentRunsDir: path.join(rootDir, 'agent-runs'),
    buildCleanup,
    shutdownDrainSeconds: opts.shutdownDrainSeconds ?? 60,
  });
  managers.push(mgr);
  return { mgr, sf, ends, cleanups, clients, logs, sentPrompts };
}

/** Create a session whose meta points at a clone path, as a repo-bound session does. */
async function createWithClone(h: Harness, clonePath: string): Promise<string> {
  const handle = await h.mgr.createSession('prompt');
  h.sf.updateMeta(handle.sessionId, { worktree_path: clonePath });
  return handle.sessionId;
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function settle(ms = 60): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe('build-output cleanup at session end paths', () => {
  it('testCleanupAfterInactivityTimeout: the inactivity end deletes the clone outputs', async () => {
    const h = build({});
    const clone = path.join(rootDir, 'clone-inactivity');
    await createWithClone(h, clone);

    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]).toMatchObject({ worktreePath: clone, agentRunsDir: path.join(rootDir, 'agent-runs') });
    expect(h.ends.length).toBe(1);
  });

  it('testCleanupAfterMaxLifetime: the session-lifetime end deletes the clone outputs', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: TINY_MINUTES });
    const clone = path.join(rootDir, 'clone-lifetime');
    await createWithClone(h, clone);

    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterGraceExpiry: the grace-period kill deletes the clone outputs', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60, graceSeconds: TINY_GRACE_S });
    const clone = path.join(rootDir, 'clone-grace');
    const sessionId = await createWithClone(h, clone);

    await h.mgr.completeSession(sessionId, 'completed');
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterSubprocessExit: an agent that exits by itself cleans its clone', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60 });
    const clone = path.join(rootDir, 'clone-exit');
    await createWithClone(h, clone);

    h.clients[0]?.exit();
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterSubprocessExitOfCompletedSession: a completed session whose agent exits is cleaned', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60, graceSeconds: 3600 });
    const clone = path.join(rootDir, 'clone-completed-exit');
    const sessionId = await createWithClone(h, clone);

    await h.mgr.completeSession(sessionId, 'completed');
    // The grace period is an hour, so only the subprocess exit can clean this session.
    h.clients[0]?.exit();
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testNoCleanupForActiveSession: a live session is never cleaned', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60 });
    await createWithClone(h, path.join(rootDir, 'clone-active'));

    await settle();

    expect(h.cleanups.length).toBe(0);
  });

  it('testCleanupWaitsForKill: no removal starts before the agent process is dead', async () => {
    let resolveKill!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveKill = resolve;
    });
    const h = build({ kill: () => gate });
    const clone = path.join(rootDir, 'clone-waits');
    await createWithClone(h, clone);

    // Inactivity fires, the kill is pending: the removal must not have started yet.
    await waitFor(() => h.ends.length === 1);
    await settle();
    expect(h.cleanups.length).toBe(0);

    resolveKill();
    await waitFor(() => h.cleanups.length === 1);
  });

  it('testCleanupRunsWhenTerminalMetaWriteFails: an ENOSPC meta write still cleans', async () => {
    const h = build({
      wrapFiles: (sf) => ({
        ...sf,
        updateMeta: (id: string, patch: Parameters<SessionFiles['updateMeta']>[1]) => {
          if (patch.status === 'failed') throw new Error('ENOSPC: no space left on device');
          return sf.updateMeta(id, patch);
        },
      }),
    });
    const clone = path.join(rootDir, 'clone-enospc');
    await createWithClone(h, clone);

    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testEndPathReturnsBeforeRemovalResolves: the end completes while the removal is pending', async () => {
    const h = build({ buildCleanup: () => new Promise<string[]>(() => {}) });
    await createWithClone(h, path.join(rootDir, 'clone-pending'));

    await waitFor(() => h.ends.length === 1);

    expect(h.ends.length).toBe(1);
    expect(h.logs.some((l) => l.includes('build cleanup failed'))).toBe(false);
  });

  it('testSecondCleanupOfSameCloneIsSkippedWhileInFlight: one removal per clone at a time', async () => {
    const calls: BuildCleanupDeps[] = [];
    const h = build({
      buildCleanup: (deps) => {
        calls.push(deps);
        return new Promise<string[]>(() => {});
      },
    });
    const clone = path.join(rootDir, 'clone-shared');
    await createWithClone(h, clone);
    await createWithClone(h, clone);

    await waitFor(() => h.ends.length === 2);

    expect(calls.length).toBe(1);
  });

  it('testCleanupRejectionIsLoggedNotThrown: a rejected removal is logged and the daemon continues', async () => {
    const h = build({ buildCleanup: () => Promise.reject(new Error('EPERM: boom')) });
    await createWithClone(h, path.join(rootDir, 'clone-reject'));

    await waitFor(() => h.logs.some((l) => l.includes('build cleanup failed')));

    expect(h.ends.length).toBe(1);
  });

  it('testCleanupLogsAndSurvivesMetaReadFailure: an unreadable meta deletes nothing and does not throw', async () => {
    let failReads = false;
    const h = build({
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      wrapFiles: (sf) => ({
        ...sf,
        readMeta: (id: string) => {
          if (failReads) throw new Error('ENOENT: meta.json pruned');
          return sf.readMeta(id);
        },
      }),
    });
    const sessionId = await createWithClone(h, path.join(rootDir, 'clone-unreadable'));
    failReads = true;

    h.clients[0]?.exit();
    await waitFor(() => h.logs.some((l) => l.includes('build cleanup skipped')));

    expect(h.cleanups.length).toBe(0);
    expect(sessionId.length).toBeGreaterThan(0);
  });
});

describe('build-output cleanup at terminate, shutdown and failed-resume end paths (task 6.1)', () => {
  it('testCleanupAfterTerminateSession: an operator terminate deletes the clone outputs', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60 });
    const clone = path.join(rootDir, 'clone-terminate');
    const sessionId = await createWithClone(h, clone);

    await h.mgr.terminateSession(sessionId);
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterShutdownOfIdleSession: an idle session shut down without a kiro id is cleaned', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60 });
    const clone = path.join(rootDir, 'clone-idle-shutdown');
    const sessionId = await createWithClone(h, clone);
    // An empty kiro_session_id makes the session not resumable, so shutdown takes the ending path.
    h.sf.updateMeta(sessionId, { kiro_session_id: '' });

    await h.mgr.shutdown();
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterShutdownOfBusySession: a busy session force-killed at the drain budget is cleaned', async () => {
    let hang = false;
    const h = build({
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      hangPrompts: () => hang,
      shutdownDrainSeconds: 0,
    });
    const clone = path.join(rootDir, 'clone-busy-shutdown');
    const sessionId = await createWithClone(h, clone);
    h.sf.updateMeta(sessionId, { kiro_session_id: '' });
    hang = true;
    void h.mgr.injectPrompt(sessionId, 'more work', 'router').catch(() => {});
    await waitFor(() => h.sentPrompts.count >= 1);

    await h.mgr.shutdown();
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupAfterShutdownOfBusyAlreadyTerminalSession: a busy session already terminal in the drain is cleaned', async () => {
    let hang = false;
    const h = build({
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      hangPrompts: () => hang,
      shutdownDrainSeconds: 0,
    });
    const clone = path.join(rootDir, 'clone-busy-terminal');
    const sessionId = await createWithClone(h, clone);
    h.sf.updateMeta(sessionId, { kiro_session_id: '' });
    hang = true;
    void h.mgr.injectPrompt(sessionId, 'more work', 'router').catch(() => {});
    await waitFor(() => h.sentPrompts.count >= 1);
    // The session reached a terminal state while its turn was still in flight.
    h.sf.updateMeta(sessionId, { status: 'completed', completed_at: Math.floor(Date.now() / 1000) });

    await h.mgr.shutdown();
    await waitFor(() => h.cleanups.length === 1);

    expect(h.cleanups[0]?.worktreePath).toBe(clone);
  });

  it('testCleanupOnAbandonOnRestart: a session with no kiro id is abandoned and its clone cleaned at once', async () => {
    const h = build({ inactivityMinutes: 60, maxLifetimeMinutes: 60 });
    const clone = path.join(rootDir, 'clone-abandon');
    const sessionId = await createWithClone(h, clone);
    h.sf.updateMeta(sessionId, { kiro_session_id: '' });

    const result = await h.mgr.resumeSessions();
    await waitFor(() => h.cleanups.length === 1);

    expect(result.terminated).toBe(1);
    expect(h.cleanups[0]?.worktreePath).toBe(clone);
    expect(h.sf.readMeta(sessionId).status).toBe('abandoned');
  });

  it('testCleanupAfterFailedResumeKillsClientFirst: the failed resume kills its client before cleaning', async () => {
    const events: string[] = [];
    let loadFails = false;
    const h = build({
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      loadFails: () => loadFails,
      kill: () => {
        events.push('kill');
        return Promise.resolve();
      },
      buildCleanup: () => {
        events.push('cleanup');
        return Promise.resolve([]);
      },
    });
    const clone = path.join(rootDir, 'clone-failed-resume');
    await createWithClone(h, clone);

    loadFails = true;
    const result = await h.mgr.resumeSessions();
    await waitFor(() => events.includes('cleanup'));

    expect(result.terminated).toBe(1);
    expect(events).toEqual(['kill', 'cleanup']);
  });

  it('testShutdownDoesNotAwaitRemoval: a pending removal does not delay shutdown', async () => {
    const started: BuildCleanupDeps[] = [];
    const h = build({
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      buildCleanup: (deps) => {
        started.push(deps);
        return new Promise<string[]>(() => {});
      },
    });
    const sessionId = await createWithClone(h, path.join(rootDir, 'clone-shutdown-pending'));
    h.sf.updateMeta(sessionId, { kiro_session_id: '' });

    // A shutdown that awaited the removal would never return and fail the test on timeout.
    await h.mgr.shutdown();
    await waitFor(() => started.length === 1);

    expect(started.length).toBe(1);
  });
});
