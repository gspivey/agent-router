/**
 * Tier 2 test: a real turn end through the daemon arms the turn-end close timer
 * (papercuts W1 task 2.1, Requirements 1.1, 1.2).
 *
 * The fake Kiro process streams an agent message and answers session/prompt with
 * stopReason "end_turn". The ACP client reports that Turn_End to the session
 * manager, which arms the close timer with the default 6 minutes (360000 ms).
 * Timers are faked so the close never fires in real time; only the arm is observed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const TURN_END_SCENARIO = path.resolve(__dirname, '../scenarios/turn-end-close-arm.json');
const SIX_MIN_MS = 6 * 60_000;

// Captured before fake timers are installed, so the test can wait in real time.
const realSetTimeout = globalThis.setTimeout;

let rootDir: string;
let db: Database;
let log: Logger;
let mgr: SessionManager | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-end-close-arm-t2-'));
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  vi.useRealTimers();
  if (mgr !== undefined) await mgr.shutdown();
  mgr = undefined;
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function waitRealMs(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

describe('a real turn end arms the close timer (papercuts W1 task 2.1, Requirements 1.1, 1.2)', () => {
  it('arms the default six-minute close timer when the agent ends its turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setSpy = vi.spyOn(globalThis, 'setTimeout');

    const sf = createSessionFiles(rootDir);
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () =>
        spawnACPClient(process.execPath, ['--import', 'tsx/esm', path.resolve(__dirname, '../harness/fake-kiro-process.ts')], {
          FAKE_KIRO_SCENARIO: TURN_END_SCENARIO,
        }),
      sessionTimeout: { inactivityMinutes: 5, maxLifetimeMinutes: 120, gracePeriodAfterMergeSeconds: 60 },
    });

    await mgr.createSession('do the task');

    // The scripted end_turn reaches the daemon over the real ACP stream; wait for the arm.
    const deadline = Date.now() + 15_000;
    const armed = (): boolean => setSpy.mock.calls.some((call) => call[1] === SIX_MIN_MS);
    while (!armed() && Date.now() < deadline) {
      await waitRealMs(25);
    }

    expect(armed()).toBe(true);
    setSpy.mockRestore();
  }, 30_000);
});
