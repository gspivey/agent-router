/**
 * Tier 2 tests: resume a session after a daemon stop (P2.64 / ROADMAP 150).
 *
 * Drives the real session manager against the fake-kiro child process. Each
 * "daemon" is a fresh createSessionManager on the same on-disk state: stop = shutdown(),
 * restart = resumeSessions(). Covers:
 * - a stopped session with kiro_session_id is reloaded via session/load,
 * - the router resume prompt arrives automatically (no test-side prompt),
 * - after 2 prior resumes a further restart abandons it (terminated_by_restart),
 * - onSessionEnded does not fire for a session left resumable.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta, type PromptSource } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const LOAD_SUCCESS_SCENARIO = path.resolve(__dirname, '../scenarios/load-session-success.json');
const ROUTER_RESUME_PROMPT =
  'The daemon restarted while you were working. Check `git status` in your worktree and continue the current item.';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
const managers: SessionManager[] = [];

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-after-stop-tier2-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    await mgr.shutdown();
  }
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** A "daemon" process: a session manager whose agents are the fake-kiro child process. */
function startDaemon(onSessionEnded?: (sessionId: string, repo: string | undefined, reason: string) => void): SessionManager {
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    log,
    acpSpawner: (sessionId: string) =>
      spawnACPClient(process.execPath, ['--import', 'tsx/esm', path.resolve(__dirname, '../harness/fake-kiro-process.ts')], {
        FAKE_KIRO_SCENARIO: LOAD_SUCCESS_SCENARIO,
        AGENT_ROUTER_SESSION_ID: sessionId,
        ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}),
        ...(process.env['HOME'] ? { HOME: process.env['HOME'] } : {}),
      }),
    ...(onSessionEnded !== undefined ? { onSessionEnded } : {}),
  });
  managers.push(mgr);
  return mgr;
}

function plantActiveSession(sessionId: string, kiroSessionId: string): void {
  const paths = sf.createSession(sessionId, 'Test prompt');
  const meta: SessionMeta = {
    session_id: sessionId,
    original_prompt: 'Test prompt',
    status: 'active',
    created_at: Math.floor(Date.now() / 1000) - 60,
    completed_at: null,
    prs: [],
    kiro_session_id: kiroSessionId,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
}

/** Prompts recorded for a session, by source. */
function promptSources(sessionId: string): PromptSource[] {
  const raw = fs.readFileSync(sf.getSessionPaths(sessionId).prompts, 'utf-8').trim();
  if (raw === '') return [];
  return raw
    .split('\n')
    .map((line) => (JSON.parse(line) as { source: PromptSource }).source);
}

describe('resume after daemon stop (P2.64)', () => {
  it('stop then restart reloads the session and delivers the router prompt automatically', async () => {
    const SESSION_ID = 'sess-oom-resume';
    plantActiveSession(SESSION_ID, 'fake-session-001');

    const ended: string[] = [];
    const first = startDaemon((id, _repo, reason) => ended.push(`${id}:${reason}`));
    expect(await first.resumeSessions()).toEqual({ resumed: 1, terminated: 0 });
    await first.shutdown(); // the stop: SIGTERM path

    // Left resumable: still active, stamped, and no onSessionEnded
    const stopped = sf.readMeta(SESSION_ID);
    expect(stopped.status).toBe('active');
    expect(typeof stopped.shutdown_at).toBe('number');
    expect(ended).toEqual([]);

    // Restart: reloaded via session/load, router prompt delivered with no test-side injection
    const second = startDaemon();
    expect(await second.resumeSessions()).toEqual({ resumed: 1, terminated: 0 });
    expect(second.getActiveSession(SESSION_ID)).not.toBeNull();
    await vi.waitFor(() => {
      expect(promptSources(SESSION_ID)).toEqual(['router']);
    });
    const afterFirstResume = sf.readMeta(SESSION_ID);
    expect(afterFirstResume.resume_count).toBe(1);
    expect(afterFirstResume.shutdown_at).toBeNull();
    await second.shutdown();

    // Second stop/restart: resume_count goes to 2
    const third = startDaemon();
    expect(await third.resumeSessions()).toEqual({ resumed: 1, terminated: 0 });
    await vi.waitFor(() => {
      expect(promptSources(SESSION_ID)).toEqual(['router', 'router']);
    });
    expect(sf.readMeta(SESSION_ID).resume_count).toBe(2);
    await third.shutdown();

    // Third restart: already resumed twice, so it is abandoned without resuming
    const fourth = startDaemon();
    expect(await fourth.resumeSessions()).toEqual({ resumed: 0, terminated: 1 });
    expect(fourth.getActiveSession(SESSION_ID)).toBeNull();
    const abandoned = sf.readMeta(SESSION_ID);
    expect(abandoned.status).toBe('abandoned');
    expect(abandoned.termination_reason).toBe('terminated_by_restart');
    expect(abandoned.resume_count).toBe(2);
    expect(promptSources(SESSION_ID)).toEqual(['router', 'router']);
  }, 30_000);
});
