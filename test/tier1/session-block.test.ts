/**
 * Tier 1 tests: the block operation (papercuts W2 task 2.1, design C2).
 *
 * Real session manager and real session files; a fake ACP client whose notifications
 * the test pushes by hand. No daemon, no network.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager, type SessionManager, type SessionBlocker } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type BlockedMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

const BLOCKED: BlockedMeta = {
  item: '151a',
  reason_code: 'credential',
  question: 'Which token should I use?',
  options: ['token A', 'token B'],
  needs: 'credential',
};
const INACTIVITY_LINE = 'Session exceeded inactivity timeout';
const LIFETIME_LINE = 'Session exceeded max lifetime';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let logs: string[];
let pushAgentNotification: (n: ACPNotification) => void;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-block-tier1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  logs = [];
});

afterEach(() => {
  db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** A fake ACP client: `notifications` yields whatever the test pushes, and never ends otherwise. */
function createFakeACP(): ACPClient {
  const queue: ACPNotification[] = [];
  let wake: (() => void) | undefined;
  const iterator: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    async next(): Promise<IteratorResult<ACPNotification>> {
      for (;;) {
        const value = queue.shift();
        if (value !== undefined) return { done: false, value };
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  pushAgentNotification = (n: ACPNotification): void => {
    queue.push(n);
    wake?.();
    wake = undefined;
  };
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('fake-session-id'),
    newSessionWithPrompt: () => Promise.resolve('fake-session-id'),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return iterator; } },
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  } satisfies ACPClient;
}

interface Harness {
  mgr: SessionManager & SessionBlocker;
  ends: () => number;
  endedReasons: () => string[];
}

function build(opts: { inactivityMinutes?: number; maxLifetimeMinutes?: number; graceSeconds?: number }): Harness {
  const log = createLogger({ level: 'info', output: (line: string) => { logs.push(line); } });
  let ends = 0;
  const endedReasons: string[] = [];
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    acpSpawner: () => createFakeACP(),
    log,
    sessionTimeout: {
      inactivityMinutes: opts.inactivityMinutes ?? 60,
      maxLifetimeMinutes: opts.maxLifetimeMinutes ?? 60,
      gracePeriodAfterMergeSeconds: opts.graceSeconds ?? 60,
    },
    onSessionEnd: () => { ends++; },
    onSessionEnded: (_id, _repo, reason) => { endedReasons.push(reason); },
  });
  return { mgr, ends: () => ends, endedReasons: () => endedReasons };
}

function count(needle: string): number {
  return logs.filter((l) => l.includes(needle)).length;
}

function streamText(sessionId: string): string {
  return fs.readFileSync(path.join(rootDir, 'sessions', sessionId, 'stream.log'), 'utf8');
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('blockSession', () => {
  it('testBlockSessionWritesBlockedMeta', async () => {
    const { mgr, ends } = build({});
    const handle = await mgr.createSession('prompt');

    await mgr.blockSession(handle.sessionId, BLOCKED);

    const meta = sf.readMeta(handle.sessionId);
    expect(meta.status).toBe('blocked');
    expect(meta.termination_reason).toBe('blocked');
    expect(meta.blocked).toEqual(BLOCKED);
    expect(typeof meta.completed_at).toBe('number');
    expect(streamText(handle.sessionId)).toContain('"reason":"blocked"');
    expect(ends()).toBe(1);
    await mgr.shutdown();
  });

  it('testBlockSessionUnknownSessionThrows', async () => {
    const { mgr, ends } = build({});
    await expect(mgr.blockSession('no-such-session', BLOCKED)).rejects.toThrow('No active session found: no-such-session');
    expect(ends()).toBe(0);
    await mgr.shutdown();
  });

  it('testBlockSessionRejectsSecondCall', async () => {
    const { mgr, ends } = build({});
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);
    const before = sf.readMeta(handle.sessionId);

    await expect(mgr.blockSession(handle.sessionId, BLOCKED)).rejects.toThrow(`Session ${handle.sessionId} is not active`);

    expect(sf.readMeta(handle.sessionId)).toEqual(before);
    expect(ends()).toBe(1);
    await mgr.shutdown();
  });

  it('testBlockSessionFiresOnSessionEndOnce', async () => {
    const { mgr, ends } = build({ inactivityMinutes: 100 / 60_000 });
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);

    await new Promise((r) => setTimeout(r, 250));

    expect(ends()).toBe(1);
    expect(count(INACTIVITY_LINE)).toBe(0);
    await mgr.shutdown();
  });

  it('testBlockSessionNotifiesRunnerAfterGrace', async () => {
    const { mgr, endedReasons } = build({ graceSeconds: 0.05 });
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);
    expect(endedReasons()).toEqual([]);

    await waitFor(() => endedReasons().length === 1);

    expect(endedReasons()).toEqual(['blocked']);
    expect(mgr.getActiveSession(handle.sessionId)).toBeNull();
    await mgr.shutdown();
  });

  it('testBlockSessionGraceIgnoresInactivityTimer', async () => {
    const { mgr, ends } = build({ inactivityMinutes: 100 / 60_000, graceSeconds: 1 });
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);

    // An agent notification inside the grace period would re-arm a 100 ms inactivity timer
    // without the guard in resetInactivityTimer.
    pushAgentNotification({ method: 'session/notification', params: { type: 'agent_message', text: 'still here' } });
    await new Promise((r) => setTimeout(r, 300));

    expect(count(INACTIVITY_LINE)).toBe(0);
    expect(ends()).toBe(1);
    expect(streamText(handle.sessionId)).not.toContain('timeout_inactivity');
    expect(sf.readMeta(handle.sessionId).termination_reason).toBe('blocked');
    await mgr.shutdown();
  });

  it('testBlockSessionGraceClearsLifetimeTimer', async () => {
    // Lifetime cap 150 ms, grace 500 ms: the cap expires inside the grace period.
    const { mgr, ends, endedReasons } = build({ maxLifetimeMinutes: 150 / 60_000, graceSeconds: 0.5 });
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);

    await new Promise((r) => setTimeout(r, 300));

    expect(count(LIFETIME_LINE)).toBe(0);
    expect(ends()).toBe(1);
    expect(endedReasons()).toEqual([]);
    const meta = sf.readMeta(handle.sessionId);
    expect(meta.status).toBe('blocked');
    expect(meta.termination_reason).toBe('blocked');
    await mgr.shutdown();
  });

  it('testCompleteSessionAfterBlockRejected', async () => {
    const { mgr, ends } = build({});
    const handle = await mgr.createSession('prompt');
    await mgr.blockSession(handle.sessionId, BLOCKED);
    const before = sf.readMeta(handle.sessionId);

    await expect(mgr.completeSession(handle.sessionId, 'merged')).rejects.toThrow(
      `Session ${handle.sessionId} already ended blocked`,
    );

    expect(sf.readMeta(handle.sessionId)).toEqual(before);
    expect(streamText(handle.sessionId).match(/"type":"session_ended"/g)?.length).toBe(1);
    expect(ends()).toBe(1);
    await mgr.shutdown();
  });
});
