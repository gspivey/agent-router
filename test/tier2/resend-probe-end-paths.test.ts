/**
 * Tier 2 test: a session that ends while its resend probe is armed clears the probe on the
 * daemon's own end paths (papercuts W1 task 11.1, Requirements 3.10, 1.7).
 *
 * The fake Kiro process answers each session/prompt with end_turn and no agent notification,
 * so the probe stays armed after delivery. Timers are faked and observed through the
 * setTimeout / clearTimeout spies, so nothing waits in real time.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, PROMPT_RESEND_TIMEOUT_MINUTES, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const RESEND_PROBE_SCENARIO = path.resolve(__dirname, '../scenarios/resend-probe-arm.json');
const PROBE_MS = PROMPT_RESEND_TIMEOUT_MINUTES * 60_000;

let rootDir: string;
let db: Database;
let log: Logger;
let mgr: SessionManager | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resend-probe-end-t2-'));
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (mgr !== undefined) await mgr.shutdown();
  mgr = undefined;
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function startManager(): SessionManager {
  const sf = createSessionFiles(rootDir);
  return createSessionManager({
    db,
    sessionFiles: sf,
    log,
    acpSpawner: () =>
      spawnACPClient(process.execPath, ['--import', 'tsx/esm', path.resolve(__dirname, '../harness/fake-kiro-process.ts')], {
        FAKE_KIRO_SCENARIO: RESEND_PROBE_SCENARIO,
      }),
    sessionTimeout: {
      inactivityMinutes: 10,
      maxLifetimeMinutes: 120,
      gracePeriodAfterMergeSeconds: 60,
      turnEndCloseMinutes: 0,
    },
  });
}

/** Handles of the probe's first-period timers, in arming order. */
function probeHandles(setSpy: MockInstance<typeof setTimeout>): unknown[] {
  return setSpy.mock.calls.flatMap((call, index) => (call[1] === PROBE_MS ? [setSpy.mock.results[index]?.value] : []));
}

describe('ending a session clears its armed resend probe (papercuts W1 task 11.1)', () => {
  it('a killed session has its probe cleared and is removed from the registry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    mgr = startManager();
    const handle = await mgr.createSession('do the task');
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');

    const [probe] = probeHandles(setSpy).slice(-1);
    expect(probe).toBeDefined();
    expect(clearSpy.mock.calls.some((call) => call[0] === probe)).toBe(false);

    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');

    expect(clearSpy.mock.calls.some((call) => call[0] === probe)).toBe(true);
    expect(mgr.getActiveSession(handle.sessionId)).toBeNull();
  }, 30_000);

  it('a completed session has its probe cleared before its grace period starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    mgr = startManager();
    const handle = await mgr.createSession('do the task');
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');

    const [probe] = probeHandles(setSpy).slice(-1);
    expect(probe).toBeDefined();

    await mgr.completeSession(handle.sessionId, 'merged');

    expect(clearSpy.mock.calls.some((call) => call[0] === probe)).toBe(true);
  }, 30_000);
});
