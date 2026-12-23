/**
 * Tier 1 tests: sessions that are still starting (papercuts W4 task 9.1,
 * Requirements 8.1, 8.2, 8.5).
 *
 * A session counts as active for its repo from the moment its ACP client is
 * spawned until createSession settles. A start that fails between the spawn
 * and registry.add is ended as `failed`: the client is killed, session_ended
 * is appended before the terminal meta, the terminal meta is written, the
 * worktree is removed, and the original error is rethrown.
 *
 * Uses mock ACP clients (no subprocess), following session-adapter-meta.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta, type StreamEntry } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';
import type { WorktreeManager } from '../../src/worktree-manager.js';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-starting-t1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** A client whose operations never settle unless the test says otherwise. */
function pendingACP(over: Partial<ACPClient> = {}): ACPClient {
  const neverEnding: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  return {
    initialize: () => Promise.resolve(),
    newSession: () => new Promise<string>(() => {}),
    newSessionWithPrompt: () => new Promise<string>(() => {}),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return neverEnding; } } as AsyncIterable<ACPNotification>,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    ...over,
  };
}

type RecordedWrite =
  | { kind: 'stream'; entry: StreamEntry }
  | { kind: 'meta'; patch: Partial<SessionMeta> };

/** Wrap the real session files so each write is recorded in call order. */
function recordingSessionFiles(writes: RecordedWrite[], opts: { failKiroIdUpdate?: boolean } = {}): SessionFiles {
  return {
    ...sf,
    createSession: (id, prompt) => sf.createSession(id, prompt),
    appendStream: (id, entry) => {
      writes.push({ kind: 'stream', entry });
      sf.appendStream(id, entry);
    },
    updateMeta: (id, patch) => {
      if (opts.failKiroIdUpdate === true && 'kiro_session_id' in patch) {
        throw new Error('meta write failed');
      }
      writes.push({ kind: 'meta', patch });
      sf.updateMeta(id, patch);
    },
    appendPrompt: (id, source, prompt) => sf.appendPrompt(id, source, prompt),
    readMeta: (id) => sf.readMeta(id),
    listSessions: () => sf.listSessions(),
    sessionExists: (id) => sf.sessionExists(id),
    getSessionPaths: (id) => sf.getSessionPaths(id),
    writeWorktreeReapedAt: (id, ts) => sf.writeWorktreeReapedAt(id, ts),
  };
}

/** Worktree manager double that records removals. */
function fakeWorktrees(removed: Array<{ repo: string; sessionId: string }>): WorktreeManager {
  return {
    ensureWorktree: (_repo, sessionId) => path.join(rootDir, 'worktrees', sessionId),
    removeWorktree: (repo, sessionId) => {
      removed.push({ repo, sessionId });
    },
  };
}

describe('hasActiveSessionForRepo counts a starting session (task 9.1, Requirements 8.1, 8.2)', () => {
  it('counts a repo while createSession is still pending', async () => {
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => pendingACP(),
    });

    // newSessionWithPrompt never settles, so createSession stays pending.
    void mgr.createSession('work on it', 'acme/api');

    expect(mgr.hasActiveSessionForRepo('acme/api')).toBe(true);
    expect(mgr.hasActiveSessionForRepo('acme/other')).toBe(false);
  });

  it('stops counting the repo once createSession rejects', async () => {
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => pendingACP({
        newSessionWithPrompt: () => Promise.reject(new Error('boom')),
      }),
    });

    await expect(mgr.createSession('work on it', 'acme/api')).rejects.toThrow('boom');
    expect(mgr.hasActiveSessionForRepo('acme/api')).toBe(false);
  });
});

describe('a failed start writes the failed terminal meta (task 9.1, Requirement 8.5)', () => {
  it('ends the session when acpSpawner throws, with no client to kill', async () => {
    const writes: RecordedWrite[] = [];
    const removed: Array<{ repo: string; sessionId: string }> = [];
    let spawnedId = '';
    const mgr = createSessionManager({
      db,
      sessionFiles: recordingSessionFiles(writes),
      log,
      worktreeManager: fakeWorktrees(removed),
      acpSpawner: (sessionId) => {
        spawnedId = sessionId;
        throw new Error('opencode adapter requires WORKDIR in the spawn environment');
      },
    });

    await expect(mgr.createSession('work on it', 'acme/api')).rejects.toThrow(
      'opencode adapter requires WORKDIR',
    );

    const meta = sf.readMeta(spawnedId);
    expect(meta.status).toBe('failed');
    expect(meta.termination_reason).toBe('failed');
    expect(typeof meta.completed_at).toBe('number');
    expect(typeof meta.terminal_at).toBe('number');
    expect(mgr.getActiveSession(spawnedId)).toBeNull();
    expect(mgr.hasActiveSessionForRepo('acme/api')).toBe(false);
    expect(removed).toEqual([{ repo: 'acme/api', sessionId: spawnedId }]);
    expect(writes).toContainEqual({
      kind: 'stream',
      entry: expect.objectContaining({ type: 'session_ended', reason: 'failed' }) as StreamEntry,
    });
  });

  it('kills the client and appends session_ended before the failed meta when initialize rejects', async () => {
    const writes: RecordedWrite[] = [];
    const removed: Array<{ repo: string; sessionId: string }> = [];
    let killed = 0;
    let spawnedId = '';
    const mgr = createSessionManager({
      db,
      sessionFiles: recordingSessionFiles(writes),
      log,
      worktreeManager: fakeWorktrees(removed),
      acpSpawner: (sessionId) => {
        spawnedId = sessionId;
        return pendingACP({
          initialize: () => Promise.reject(new Error('protocol version mismatch')),
          kill: () => {
            killed += 1;
            return Promise.resolve();
          },
        });
      },
    });

    await expect(mgr.createSession('work on it', 'acme/api')).rejects.toThrow('protocol version mismatch');

    expect(killed).toBe(1);
    const sessionEndedAt = writes.findIndex(
      (w) => w.kind === 'stream' && w.entry.type === 'session_ended' && w.entry.reason === 'failed',
    );
    const failedMetaAt = writes.findIndex(
      (w) => w.kind === 'meta' && w.patch.status === 'failed',
    );
    expect(sessionEndedAt).toBeGreaterThanOrEqual(0);
    expect(failedMetaAt).toBeGreaterThan(sessionEndedAt);
    expect(writes[failedMetaAt]).toEqual({
      kind: 'meta',
      patch: expect.objectContaining({ status: 'failed', termination_reason: 'failed' }) as Partial<SessionMeta>,
    });

    const meta = sf.readMeta(spawnedId);
    expect(meta.status).toBe('failed');
    expect(typeof meta.terminal_at).toBe('number');
    expect(removed).toEqual([{ repo: 'acme/api', sessionId: spawnedId }]);
    expect(mgr.hasActiveSessionForRepo('acme/api')).toBe(false);
  });

  it('kills the client when newSessionWithPrompt rejects and rethrows the original error', async () => {
    const writes: RecordedWrite[] = [];
    let killed = 0;
    let spawnedId = '';
    const mgr = createSessionManager({
      db,
      sessionFiles: recordingSessionFiles(writes),
      log,
      acpSpawner: (sessionId) => {
        spawnedId = sessionId;
        return pendingACP({
          newSessionWithPrompt: () => Promise.reject(new Error('no sessionID reported')),
          kill: () => {
            killed += 1;
            return Promise.resolve();
          },
        });
      },
    });

    await expect(mgr.createSession('work on it')).rejects.toThrow('no sessionID reported');

    expect(killed).toBe(1);
    expect(sf.readMeta(spawnedId).status).toBe('failed');
    expect(writes.some((w) => w.kind === 'meta' && w.patch.status === 'failed')).toBe(true);
  });

  it('treats a kiro_session_id updateMeta failure as a failed start', async () => {
    const writes: RecordedWrite[] = [];
    let killed = 0;
    let spawnedId = '';
    const mgr = createSessionManager({
      db,
      sessionFiles: recordingSessionFiles(writes, { failKiroIdUpdate: true }),
      log,
      acpSpawner: (sessionId) => {
        spawnedId = sessionId;
        return pendingACP({
          newSessionWithPrompt: () => Promise.resolve('acp-1'),
          kill: () => {
            killed += 1;
            return Promise.resolve();
          },
        });
      },
    });

    await expect(mgr.createSession('work on it')).rejects.toThrow('meta write failed');

    expect(killed).toBe(1);
    expect(sf.readMeta(spawnedId).status).toBe('failed');
    expect(mgr.getActiveSession(spawnedId)).toBeNull();
  });

  it('logs a kill rejection and still rethrows the original start error', async () => {
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => pendingACP({
        newSessionWithPrompt: () => Promise.reject(new Error('start failed')),
        kill: () => Promise.reject(new Error('kill failed')),
      }),
    });

    await expect(mgr.createSession('work on it', 'acme/api')).rejects.toThrow('start failed');
    expect(mgr.hasActiveSessionForRepo('acme/api')).toBe(false);
  });
});
