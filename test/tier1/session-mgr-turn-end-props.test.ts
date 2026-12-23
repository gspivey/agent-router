/**
 * Papercuts W1 task 8.3, Property 1: Turn-End Close Timeout Monotonicity (Requirements 1.2, 1.4).
 *
 * For any turn end, the turn-end close timer fires exactly TURN_END_CLOSE_WAIT_MINUTES (45)
 * after the Turn_End when TURN_END_WAIT_MESSAGE_REGEX matches the final message, and exactly
 * turnEndCloseMinutes (6 when unset) minutes after it otherwise. Messages that match the
 * limit regex never arm the timer (Requirement 1.5), so the generator excludes them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  createSessionManager,
  TURN_END_CLOSE_DEFAULT_MINUTES,
  TURN_END_CLOSE_WAIT_MINUTES,
  TURN_END_LIMIT_MESSAGE_REGEX,
  TURN_END_WAIT_MESSAGE_REGEX,
  type SessionManager,
} from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

const MIN_MS = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A minimal push-driven ACP client that reports turn ends through onTurnEnd. */
function makeAcp() {
  const queued: ACPNotification[] = [];
  let wake: (() => void) | undefined;
  const turnEndHandlers: Array<(stopReason: string | undefined) => void> = [];

  const notifications: AsyncIterable<ACPNotification> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<ACPNotification>> {
          while (queued.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          const value = queued.shift();
          if (value === undefined) return { done: true, value: undefined };
          return { done: false, value };
        },
        async return(): Promise<IteratorResult<ACPNotification>> {
          return { done: true, value: undefined };
        },
      };
    },
  };

  const acp: ACPClient = {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('acp-1'),
    newSessionWithPrompt: () => Promise.resolve('acp-1'),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    onTurnEnd(handler) {
      turnEndHandlers.push(handler);
    },
  };

  return {
    acp,
    push(notification: ACPNotification) {
      queued.push(notification);
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
    endTurn(stopReason: string) {
      for (const handler of turnEndHandlers) handler(stopReason);
    },
  };
}

const chunk = (text: string): ACPNotification => ({
  method: 'session/update',
  params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } },
});

/** The delay the requirements fix for a turn end, in minutes. */
function expectedCloseMinutes(finalMessage: string, configured: number | undefined): number {
  if (TURN_END_WAIT_MESSAGE_REGEX.test(finalMessage)) return TURN_END_CLOSE_WAIT_MINUTES;
  return configured ?? TURN_END_CLOSE_DEFAULT_MINUTES;
}

/** Messages that the arm-time limit guard would block; they are outside the property. */
const messageArb = fc
  .oneof(
    fc.constantFrom('still running', 'waiting for CI', 'will check the build', 'once it finishes', 'Task complete'),
    fc.string({ maxLength: 80 }),
  )
  .filter((message) => !TURN_END_LIMIT_MESSAGE_REGEX.test(message));

const configuredArb = fc.option(fc.integer({ min: 1, max: 120 }), { nil: undefined });

interface Run {
  rootDir: string;
  sf: SessionFiles;
  db: Database;
  mgr: SessionManager;
  acp: ReturnType<typeof makeAcp>;
}

async function startRun(turnEndCloseMinutes: number | undefined): Promise<Run> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-turn-end-props-'));
  const sf = createSessionFiles(rootDir);
  const db = initDatabase(path.join(rootDir, 'agent-router.db'));
  const acp = makeAcp();
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    log: createLogger({ level: 'error', output: () => {} }),
    acpSpawner: () => acp.acp,
    sessionTimeout: {
      inactivityMinutes: 5,
      // Longer than any generated N, so the max-lifetime timer never ends the session
      // at the same instant as the close timer (that precedence is not under test here).
      maxLifetimeMinutes: 1000,
      gracePeriodAfterMergeSeconds: 60,
      ...(turnEndCloseMinutes !== undefined ? { turnEndCloseMinutes } : {}),
    },
  });
  await mgr.createSession('do the task');
  await vi.advanceTimersByTimeAsync(0);
  return { rootDir, sf, db, mgr, acp };
}

async function endRun(run: Run): Promise<void> {
  vi.clearAllTimers();
  await run.db.shutdown();
  fs.rmSync(run.rootDir, { recursive: true, force: true });
}

describe('turn-end close timeout monotonicity (papercuts W1 task 8.3, Property 1, Requirements 1.2, 1.4)', () => {
  it('testTurnEndCloseTimeoutMonotonicity', async () => {
    await fc.assert(
      fc.asyncProperty(messageArb, configuredArb, async (finalMessage, configured) => {
        const run = await startRun(configured);
        try {
          const complete = vi.spyOn(run.mgr, 'completeSession');
          run.acp.push(chunk(finalMessage));
          run.acp.endTurn('end_turn');
          await vi.advanceTimersByTimeAsync(0);

          const minutes = expectedCloseMinutes(finalMessage, configured);
          await vi.advanceTimersByTimeAsync(minutes * MIN_MS - 1);
          expect(complete).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(complete).toHaveBeenCalledTimes(1);
        } finally {
          await endRun(run);
        }
      }),
      { numRuns: 100 },
    );
  }, 120_000);
});
