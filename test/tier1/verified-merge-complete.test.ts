/**
 * Tier 1 tests: a verifier-confirmed merge completes a still-registered session
 * (ROADMAP 148, BACKLOG P2.66).
 *
 * Real session manager + real verifier + real session files; fake GitHub and a
 * never-ending fake ACP client. No daemon, no network.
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
import { createVerifier, type VerifySessionFn } from '../../src/verify-session.js';
import type { GitHubClient, PullState, MergeResult } from '../../src/github.js';

const COMPLETED_LINE = 'Session auto-completed, starting grace period';
const INACTIVITY_LINE = 'Session exceeded inactivity timeout';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let logs: string[];
let prMerged: boolean;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-merge-tier1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  logs = [];
  prMerged = true;
});

afterEach(() => {
  db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function createFakeACP(): ACPClient {
  const never: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('fake-session-id'),
    newSessionWithPrompt: () => Promise.resolve('fake-session-id'),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return never; } } as AsyncIterable<ACPNotification>,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  } satisfies ACPClient;
}

/** GitHub fake whose PR is merged or open depending on `prMerged`. */
function createFakeGitHub(): GitHubClient {
  return {
    async getPullState(): Promise<PullState> {
      return prMerged
        ? { number: 1, state: 'closed', merged: true, mergeCommitSha: 'abc', headSha: null }
        : { number: 1, state: 'open', merged: false, mergeCommitSha: null, headSha: null };
    },
    async mergePullRequest(): Promise<MergeResult> {
      throw new Error('fake: not used');
    },
    async getCheckRunsForRef(): Promise<never[]> {
      return [];
    },
    async getFileContents(): Promise<string> {
      throw new Error('fake: not used');
    },
  };
}

interface Harness {
  mgr: SessionManager;
  verify: VerifySessionFn;
  ends: () => number;
}

function build(opts: { inactivityMinutes?: number }): Harness {
  const log = createLogger({ level: 'info', output: (line: string) => { logs.push(line); } });
  let mgrRef: SessionManager | undefined;
  const verify = createVerifier({
    sessionFiles: sf,
    github: createFakeGitHub(),
    log,
    onVerifiedMerged: (id: string) => mgrRef?.handleVerifiedMerged(id),
  });
  let ends = 0;
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    acpSpawner: () => createFakeACP(),
    log,
    verify,
    sessionTimeout: {
      inactivityMinutes: opts.inactivityMinutes ?? 60,
      maxLifetimeMinutes: 60,
      gracePeriodAfterMergeSeconds: 60,
    },
    onSessionEnd: () => { ends++; },
  });
  mgrRef = mgr;
  return { mgr, verify, ends: () => ends };
}

function count(needle: string): number {
  return logs.filter((l) => l.includes(needle)).length;
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('verified merge completes a registered session', () => {
  it('agent complete_session on a merged PR runs completeSession exactly once', async () => {
    const { mgr, ends } = build({});
    const handle = await mgr.createSession('prompt');
    await mgr.registerPR(handle.sessionId, 'o/r', 1);

    await mgr.completeSession(handle.sessionId, 'merged');

    expect(count(COMPLETED_LINE)).toBe(1);
    expect(ends()).toBe(1);
    expect(sf.readMeta(handle.sessionId).termination_reason).toBe('merged');
    await mgr.shutdown();
  });

  it('a verify that finds the merge (agent went idle, no complete_session) completes the session once', async () => {
    const { mgr, verify, ends } = build({});
    const handle = await mgr.createSession('prompt');
    await mgr.registerPR(handle.sessionId, 'o/r', 1);

    const first = await verify(handle.sessionId);
    expect(first).toEqual({ verified: true, termination_reason: 'merged' });

    await waitFor(() => count(COMPLETED_LINE) === 1);
    expect(ends()).toBe(1);

    // A repeat verify is already_verified and must not complete again.
    const second = await verify(handle.sessionId);
    expect(second).toEqual({ verified: false, reason: 'already_verified' });
    await new Promise((r) => setTimeout(r, 50));
    expect(count(COMPLETED_LINE)).toBe(1);
    expect(ends()).toBe(1);
    await mgr.shutdown();
  });

  it('inactivity-path verify that finds the merge does not call completeSession', async () => {
    const { mgr, ends } = build({ inactivityMinutes: 100 / 60_000 });
    const handle = await mgr.createSession('prompt');
    await mgr.registerPR(handle.sessionId, 'o/r', 1);

    await waitFor(() => mgr.getActiveSession(handle.sessionId) === null);

    expect(count(INACTIVITY_LINE)).toBe(1);
    expect(count(COMPLETED_LINE)).toBe(0);
    expect(ends()).toBe(1);
    expect(sf.readMeta(handle.sessionId).termination_reason).toBe('merged');
    await mgr.shutdown();
  });

  it('a failed completeSession (PRs still open) clears the flag so a later merge still completes', async () => {
    const { mgr, verify, ends } = build({});
    const handle = await mgr.createSession('prompt');
    await mgr.registerPR(handle.sessionId, 'o/r', 1);

    prMerged = false;
    await expect(mgr.completeSession(handle.sessionId, 'merged')).rejects.toThrow();
    expect(count(COMPLETED_LINE)).toBe(0);

    prMerged = true;
    const result = await verify(handle.sessionId);
    expect(result).toEqual({ verified: true, termination_reason: 'merged' });
    await waitFor(() => count(COMPLETED_LINE) === 1);
    expect(ends()).toBe(1);
    await mgr.shutdown();
  });

  it('handleVerifiedMerged on an unregistered session is a silent no-op', () => {
    const { mgr, ends } = build({});
    expect(() => mgr.handleVerifiedMerged('no-such-session')).not.toThrow();
    expect(count(COMPLETED_LINE)).toBe(0);
    expect(ends()).toBe(0);
  });
});
