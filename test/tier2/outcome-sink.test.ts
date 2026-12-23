/**
 * Tier 2 tests: the report_outcome sink against a real session manager and the fake Kiro
 * backend (papercuts W2 task 3.1, design C3). A `blocked` report ends the session through the
 * block operation; any other report leaves it active.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager, type SessionBlocker } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { createSessionOutcomeSink } from '../../src/session-outcome.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SIMPLE_ECHO_SCENARIO = path.resolve(__dirname, '../scenarios/simple-echo.json');

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager & SessionBlocker;
let ended: Array<{ sessionId: string; reason: string }>;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-sink-tier2-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
  await kiro.loadScenario(SIMPLE_ECHO_SCENARIO);
  ended = [];

  mgr = createSessionManager({
    db,
    sessionFiles: sf,
    acpSpawner: (sessionId: string) => {
      const cfg = kiro.spawnConfig();
      return spawnACPClient(cfg.command, cfg.args, {
        ...cfg.env,
        AGENT_ROUTER_SESSION_ID: sessionId,
      });
    },
    log,
    sessionTimeout: {
      inactivityMinutes: 60,
      maxLifetimeMinutes: 60,
      gracePeriodAfterMergeSeconds: 0.2,
    },
    onSessionEnded: (sessionId, _repo, reason) => { ended.push({ sessionId, reason }); },
  });
});

afterEach(async () => {
  await mgr.shutdown();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeSink(): ReturnType<typeof createSessionOutcomeSink> {
  return createSessionOutcomeSink({ sessionMgr: mgr, sessionFiles: sf, log });
}

describe('report_outcome sink through the session manager (papercuts W2 task 3.1)', () => {
  it('a blocked report ends the active session blocked and kills it after the grace period', async () => {
    const handle = await mgr.createSession('Work on ROADMAP item 151a.');
    const sessionId = handle.sessionId;

    const accepted = makeSink()({
      sessionId,
      outcome: 'blocked',
      reason_code: null,
      reason: null,
      blocked: { item: '151a', question: 'Which token?', reason_code: 'credential', options: ['A', 'B'] },
      pr_url: null,
    });

    expect(accepted).toBe(true);
    // blockSession runs asynchronously; wait for the terminal meta it writes.
    await waitFor(() => sf.readMeta(sessionId).status === 'blocked');
    const meta = sf.readMeta(sessionId);
    expect(meta.termination_reason).toBe('blocked');
    expect(meta.blocked).toEqual({
      item: '151a',
      question: 'Which token?',
      reason_code: 'credential',
      options: ['A', 'B'],
    });

    await waitFor(() => ended.length === 1);
    expect(ended).toEqual([{ sessionId, reason: 'blocked' }]);
  });

  it('a succeeded report leaves the session active', async () => {
    const handle = await mgr.createSession('Work on ROADMAP item 151a.');
    const sessionId = handle.sessionId;

    const accepted = makeSink()({
      sessionId,
      outcome: 'succeeded',
      reason_code: null,
      reason: null,
      blocked: null,
      pr_url: null,
    });

    expect(accepted).toBe(false);
    expect(sf.readMeta(sessionId).status).toBe('active');
    expect(mgr.getActiveSession(sessionId)).not.toBeNull();
    expect(ended).toEqual([]);
  });

  it('a blocked report with a bad item is refused and the session stays active', async () => {
    const handle = await mgr.createSession('Work on ROADMAP item 151a.');
    const sessionId = handle.sessionId;

    const accepted = makeSink()({
      sessionId,
      outcome: 'blocked',
      reason_code: null,
      reason: null,
      blocked: { item: '151A', question: 'Which token?' },
      pr_url: null,
    });

    expect(accepted).toBe(false);
    expect(sf.readMeta(sessionId).status).toBe('active');
    expect(mgr.getActiveSession(sessionId)).not.toBeNull();
    expect(ended).toEqual([]);
  });
});
