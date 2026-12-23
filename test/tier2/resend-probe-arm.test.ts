/**
 * Tier 2 test: a router prompt delivered through the daemon arms the resend probe (papercuts
 * W1 task 10.1, Requirements 3.1, 3.7, 3.9).
 *
 * The fake Kiro process answers every session/prompt with end_turn and no agent notification,
 * so no real agent event cancels the probe. The probe's 5-minute first period is observed
 * through the setTimeout / clearTimeout spies; timers are faked so it never fires in real time.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resend-probe-arm-t2-'));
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

describe('a delivered router prompt arms the resend probe (papercuts W1 task 10.1, Requirement 3.1)', () => {
  it('arms the five-minute probe at delivery and leaves it armed when the turn ends without an agent event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    const sf = createSessionFiles(rootDir);
    mgr = createSessionManager({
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

    const handle = await mgr.createSession('do the task');
    const probeArms = (): number[] =>
      setSpy.mock.calls.flatMap((call, index) => (call[1] === PROBE_MS ? [index] : []));
    const armsBefore = probeArms().length;

    // The delivery runs the probe's arming hook before sendPrompt; the scripted end_turn then
    // lets injectPrompt resolve.
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');

    const arms = probeArms();
    expect(arms.length).toBe(armsBefore + 1);

    // No agent event answered the prompt, so the probe handle was never cleared.
    const probeHandle = setSpy.mock.results[arms[arms.length - 1] ?? -1]?.value;
    expect(clearSpy.mock.calls.some((call) => call[0] === probeHandle)).toBe(false);
  }, 30_000);
});
