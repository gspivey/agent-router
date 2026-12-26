/**
 * Tier 1 tests: resume sessions after a daemon stop (P2.64 / ROADMAP 150).
 *
 * - shutdown() leaves a session with a kiro_session_id `active` with `shutdown_at`
 *   and no onSessionEnded call; a session without one is abandoned as `shutdown`.
 * - resumeSessions() abandons a shutdown-marked session that already resumed twice
 *   (`terminated_by_restart`) without loading it.
 * - A successful shutdown-marked resume increments resume_count, clears shutdown_at,
 *   and injects the router prompt; a plain (crash) resume does neither.
 *
 * Uses mock ACP clients (no subprocess), following session-recovery.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

const ROUTER_RESUME_PROMPT =
  'The daemon restarted while you were working. Check `git status` in your worktree and continue where you left off.';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-after-stop-t1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

interface FakeACPOptions {
  kiroSessionId: string;
  onLoad?: () => void;
  onPrompt?: (prompt: string) => void;
}

/** Mock ACP client: every operation succeeds; the notification stream never ends. */
function createFakeACP(opts: FakeACPOptions): ACPClient {
  const neverEnding: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };

  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve(opts.kiroSessionId),
    newSessionWithPrompt: () => Promise.resolve(opts.kiroSessionId),
    loadSession: () => {
      opts.onLoad?.();
      return Promise.resolve();
    },
    sendPrompt: (prompt: string) => {
      opts.onPrompt?.(prompt);
      return Promise.resolve();
    },
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return neverEnding; } } as AsyncIterable<ACPNotification>,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  } satisfies ACPClient;
}

/** Plant an `active` session on disk, simulating pre-stop state. */
function plantSession(sessionId: string, extra: Partial<SessionMeta>): void {
  const paths = sf.createSession(sessionId, 'Test prompt');
  const meta: SessionMeta = {
    session_id: sessionId,
    original_prompt: 'Test prompt',
    status: 'active',
    created_at: Math.floor(Date.now() / 1000) - 60,
    completed_at: null,
    prs: [],
    ...extra,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
}

describe('shutdown() leaves resumable sessions active (P2.64)', () => {
  it('stamps shutdown_at on a session with kiro_session_id and abandons one without', async () => {
    const kiroIds = ['kiro-resumable', ''];
    const ended: string[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => createFakeACP({ kiroSessionId: kiroIds.shift() ?? '' }),
      onSessionEnded: (sessionId, _repo, reason) => {
        ended.push(`${sessionId}:${reason}`);
      },
    });

    const resumable = await mgr.createSession('keep me');
    const plain = await mgr.createSession('drop me');
    expect(sf.readMeta(resumable.sessionId).kiro_session_id).toBe('kiro-resumable');
    expect(sf.readMeta(plain.sessionId).kiro_session_id ?? '').toBe('');

    await mgr.shutdown();

    const kept = sf.readMeta(resumable.sessionId);
    expect(kept.status).toBe('active');
    expect(kept.completed_at).toBeNull();
    expect(typeof kept.shutdown_at).toBe('number');
    expect(kept.termination_reason).toBeUndefined();

    const dropped = sf.readMeta(plain.sessionId);
    expect(dropped.status).toBe('abandoned');
    expect(dropped.termination_reason).toBe('shutdown');

    // onSessionEnded fires only for the abandoned session, never for the resumable one
    expect(ended).toEqual([`${plain.sessionId}:shutdown`]);
    expect(mgr.getActiveSession(resumable.sessionId)).toBeNull();
  });
});

describe('resumeSessions() shutdown-marked resume (P2.64)', () => {
  it('abandons a shutdown-marked session that already resumed twice, without loading it', async () => {
    plantSession('sess-capped', {
      kiro_session_id: 'kiro-1',
      shutdown_at: 1000,
      resume_count: 2,
    });

    let loads = 0;
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => createFakeACP({ kiroSessionId: 'kiro-1', onLoad: () => { loads++; } }),
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 0, terminated: 1 });
    expect(loads).toBe(0);

    const meta = sf.readMeta('sess-capped');
    expect(meta.status).toBe('abandoned');
    expect(meta.termination_reason).toBe('terminated_by_restart');
    expect(meta.resume_count).toBe(2);
    expect(mgr.getActiveSession('sess-capped')).toBeNull();
    await mgr.shutdown();
  });

  it('resumes a shutdown-marked session: increments resume_count, clears shutdown_at, injects the router prompt', async () => {
    plantSession('sess-marked', { kiro_session_id: 'kiro-1', shutdown_at: 1000 });

    const prompts: string[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => createFakeACP({ kiroSessionId: 'kiro-1', onPrompt: (p) => { prompts.push(p); } }),
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 1, terminated: 0 });

    const meta = sf.readMeta('sess-marked');
    expect(meta.status).toBe('active');
    expect(meta.shutdown_at).toBeNull();
    expect(meta.resume_count).toBe(1);
    expect(mgr.getActiveSession('sess-marked')).not.toBeNull();

    // The prompt is delivered by the session's turn queue without any test-side injection
    await vi.waitFor(() => {
      expect(prompts).toEqual([ROUTER_RESUME_PROMPT]);
    });
    await mgr.shutdown();
  });

  it('a plain resume (no shutdown_at) does not count, clear, or inject', async () => {
    plantSession('sess-plain', { kiro_session_id: 'kiro-1' });

    const prompts: string[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => createFakeACP({ kiroSessionId: 'kiro-1', onPrompt: (p) => { prompts.push(p); } }),
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 1, terminated: 0 });

    const meta = sf.readMeta('sess-plain');
    expect(meta.resume_count).toBeUndefined();
    expect(meta.shutdown_at).toBeUndefined();
    expect(prompts).toEqual([]);
    await mgr.shutdown();
  });
});
