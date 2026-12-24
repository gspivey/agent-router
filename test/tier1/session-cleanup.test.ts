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

function createFakeClient(kill: () => Promise<void>): FakeClient {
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
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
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
}): Harness {
  const logs: string[] = [];
  const log = createLogger({ level: 'debug', output: (line: string) => { logs.push(line); } });
  const baseSf = createSessionFiles(rootDir);
  const sf = opts.wrapFiles ? opts.wrapFiles(baseSf) : baseSf;
  const ends: string[] = [];
  const cleanups: BuildCleanupDeps[] = [];
  const clients: FakeClient[] = [];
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
      const client = createFakeClient(opts.kill ?? (() => Promise.resolve()));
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
  });
  managers.push(mgr);
  return { mgr, sf, ends, cleanups, clients, logs };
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
