/**
 * Tier 2 test: a real turn end through the daemon fires the close timer and closes the
 * session (papercuts W1 task 5.1, Requirements 1.9, 1.15).
 *
 * The fake Kiro process streams "Task complete" and answers session/prompt with stopReason
 * "end_turn". The ACP client reports that Turn_End, the close timer is armed, and with a
 * two-second turnEndCloseMinutes (2 / 60) it fires in real time and calls completeSession with
 * the reason "ended_without_report: Task complete". Real timers are used here: the close fires
 * in about two seconds.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const TURN_END_SCENARIO = path.resolve(__dirname, '../scenarios/turn-end-close-arm.json');

let rootDir: string;
let db: Database;
let log: Logger;
let sf: SessionFiles;
let mgr: SessionManager | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-end-close-fire-t2-'));
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  sf = createSessionFiles(rootDir);
});

afterEach(async () => {
  if (mgr !== undefined) await mgr.shutdown();
  mgr = undefined;
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function readStreamEntries(sessionDir: string): Array<Record<string, unknown>> {
  const content = fs.readFileSync(path.join(sessionDir, 'stream.log'), 'utf-8').trim();
  if (!content) return [];
  return content.split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('the close timer fires through the daemon (papercuts W1 task 5.1, Requirements 1.9, 1.15)', () => {
  it('closes the session with ended_without_report and the first line of the final message', async () => {
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () =>
        spawnACPClient(process.execPath, ['--import', 'tsx/esm', path.resolve(__dirname, '../harness/fake-kiro-process.ts')], {
          FAKE_KIRO_SCENARIO: TURN_END_SCENARIO,
        }),
      sessionTimeout: {
        inactivityMinutes: 5,
        maxLifetimeMinutes: 120,
        gracePeriodAfterMergeSeconds: 60,
        turnEndCloseMinutes: 2 / 60,
      },
    });

    const handle = await mgr.createSession('do the task');

    // The close fires about two seconds after the scripted end_turn; wait for its termination.
    const deadline = Date.now() + 15_000;
    while (sf.readMeta(handle.sessionId).termination_reason === undefined && Date.now() < deadline) {
      await sleep(50);
    }

    const meta = sf.readMeta(handle.sessionId);
    expect(meta.termination_reason).toBe('ended_without_report: Task complete');
    expect(meta.status).toBe('completed');

    const endEntry = readStreamEntries(handle.paths.dir).find((e) => e['type'] === 'session_ended');
    expect(endEntry).toBeDefined();
    expect(endEntry!['reason']).toBe('ended_without_report: Task complete');
  }, 30_000);
});

describe('the close timer handles a verify result at fire time through the daemon (papercuts W1 task 6.1, Requirement 1.14)', () => {
  it('leaves the session open when verify reports unknown_session at fire time', async () => {
    const verifyCalls: string[] = [];
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () =>
        spawnACPClient(process.execPath, ['--import', 'tsx/esm', path.resolve(__dirname, '../harness/fake-kiro-process.ts')], {
          FAKE_KIRO_SCENARIO: TURN_END_SCENARIO,
        }),
      sessionTimeout: {
        inactivityMinutes: 5,
        maxLifetimeMinutes: 120,
        gracePeriodAfterMergeSeconds: 60,
        turnEndCloseMinutes: 2 / 60,
      },
      verify: (sessionId) => {
        verifyCalls.push(sessionId);
        return Promise.resolve({ verified: false, reason: 'unknown_session' });
      },
    });

    const handle = await mgr.createSession('do the task');

    // The close timer fires about two seconds after the scripted end_turn and asks verify once.
    const deadline = Date.now() + 15_000;
    while (verifyCalls.length === 0 && Date.now() < deadline) {
      await sleep(50);
    }
    await sleep(300);

    // No completeSession follows: it would call verify a second time and write a session_ended.
    expect(verifyCalls).toEqual([handle.sessionId]);
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(readStreamEntries(handle.paths.dir).some((e) => e['type'] === 'session_ended')).toBe(false);
  }, 30_000);
});
