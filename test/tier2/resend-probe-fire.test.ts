/**
 * Tier 2 test: a router prompt that gets no agent event is resent once, then dropped, through
 * the daemon (papercuts W1 task 12.1, Requirements 3.1, 3.2, 3.3, 3.5).
 *
 * The fake Kiro process ends every turn with end_turn and no notification (the same scenario as
 * the arming test). The router prompt therefore arms the probe at delivery and gets no agent
 * event. After the first five-minute period the probe cancels, resends once through the real ACP
 * pipes and writes prompt_resent; after the second period, with no agent event, it writes
 * prompt_dropped. Only setTimeout and clearTimeout are faked; the pipes run on the real loop.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSessionManager, PROMPT_RESEND_TIMEOUT_MINUTES, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const RESEND_PROBE_SCENARIO = path.resolve(__dirname, '../scenarios/resend-probe-arm.json');
const PROBE_MS = PROMPT_RESEND_TIMEOUT_MINUTES * 60_000;

let rootDir: string;
let db: Database;
let log: Logger;
let sf: SessionFiles;
let mgr: SessionManager | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resend-probe-fire-t2-'));
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  sf = createSessionFiles(rootDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (mgr !== undefined) await mgr.shutdown();
  mgr = undefined;
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** Stream entries of the session, parsed, in write order. */
function streamEntries(sessionId: string): Array<{ type?: unknown; prompt_source?: unknown }> {
  const text = fs.readFileSync(sf.getSessionPaths(sessionId).stream, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const entry: { type?: unknown; prompt_source?: unknown } = JSON.parse(line);
      return entry;
    });
}

function countType(sessionId: string, type: string): number {
  return streamEntries(sessionId).filter((entry) => entry.type === type).length;
}

/** Poll on real time (the fake agent answers over real pipes) until the condition holds. */
async function waitForReal(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i++) await sleep(10);
}

describe('a silent router prompt is resent once, then dropped (papercuts W1 task 12.1, Requirements 3.1 to 3.5)', () => {
  it('resends once after the first quiet period and drops after the second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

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
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    const routerInjections = (): number =>
      streamEntries(handle.sessionId).filter((entry) => entry.type === 'prompt_injected' && entry.prompt_source === 'router').length;
    expect(routerInjections()).toBe(1);
    expect(countType(handle.sessionId, 'prompt_resent')).toBe(0);

    // First period ends: one resend, written at enqueue, delivered over the real pipes.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(countType(handle.sessionId, 'prompt_resent')).toBe(1);
    await waitForReal(() => routerInjections() === 2);
    expect(routerInjections()).toBe(2);
    expect(countType(handle.sessionId, 'prompt_dropped')).toBe(0);

    // Second quiet period ends with no agent event: dropped, and never resent again.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(countType(handle.sessionId, 'prompt_resent')).toBe(1);
    expect(countType(handle.sessionId, 'prompt_dropped')).toBe(1);
    expect(routerInjections()).toBe(2);
  }, 30_000);
});
