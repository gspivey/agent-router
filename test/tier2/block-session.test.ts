/**
 * Tier 2 tests: the block operation against a real session manager and the fake Kiro
 * backend (papercuts W2 task 2.1, design C2). A blocked session keeps its registry entry
 * through the grace period, then the agent process is killed and the end reason is `blocked`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager, type SessionBlocker } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type BlockedMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SIMPLE_ECHO_SCENARIO = path.resolve(__dirname, '../scenarios/simple-echo.json');

const BLOCKED: BlockedMeta = {
  item: '151a',
  reason_code: 'credential',
  question: 'Which token should I use?',
  options: ['token A', 'token B'],
  needs: 'credential',
};

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager & SessionBlocker;
let ended: Array<{ sessionId: string; reason: string }>;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'block-session-tier2-'));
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

describe('blockSession (papercuts W2 task 2.1)', () => {
  it('ends an active session blocked, then kills it after the grace period with reason blocked', async () => {
    const handle = await mgr.createSession('Work on ROADMAP item 151a.');
    const sessionId = handle.sessionId;

    await mgr.blockSession(sessionId, BLOCKED);

    const meta = sf.readMeta(sessionId);
    expect(meta.status).toBe('blocked');
    expect(meta.termination_reason).toBe('blocked');
    expect(meta.blocked).toEqual(BLOCKED);
    // Still registered during the grace period.
    expect(mgr.getActiveSession(sessionId)).not.toBeNull();

    await waitFor(() => ended.length === 1);
    expect(ended).toEqual([{ sessionId, reason: 'blocked' }]);
    expect(mgr.getActiveSession(sessionId)).toBeNull();
    expect(sf.readMeta(sessionId).status).toBe('blocked');
  });

  it('rejects complete_session for a session that ended blocked, and leaves its meta unchanged', async () => {
    const handle = await mgr.createSession('Work on ROADMAP item 151a.');
    const sessionId = handle.sessionId;
    await mgr.blockSession(sessionId, BLOCKED);
    const before = sf.readMeta(sessionId);

    await expect(mgr.completeSession(sessionId, 'merged')).rejects.toThrow(
      `Session ${sessionId} already ended blocked`,
    );

    expect(sf.readMeta(sessionId)).toEqual(before);
    await waitFor(() => ended.length === 1);
    expect(ended.map((e) => e.reason)).toEqual(['blocked']);
  });
});
