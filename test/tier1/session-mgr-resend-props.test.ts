/**
 * Papercuts W1 task 12.3, Property 2: Resend Probe Single Trigger (Requirements 3.1, 3.2, 3.5).
 *
 * For any injected router or webhook prompt where no real agent event arrives within
 * PROMPT_RESEND_TIMEOUT_MINUTES, the resend probe triggers exactly once and stops monitoring
 * that prompt. Usage and quota updates interleaved before the period ends are not real events,
 * so they do not change the count. Time run after the first period (the second quiet period and
 * beyond) never resends again.
 */
import { it, expect, vi } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager, PROMPT_RESEND_TIMEOUT_MINUTES } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

const PROBE_MS = PROMPT_RESEND_TIMEOUT_MINUTES * 60_000;

const usageUpdate: ACPNotification = { method: '_kiro.dev/metadata', params: {} };

/** A minimal ACP client: sends resolve at once, notifications are pushed by the test. */
function fakeAcp(): {
  acp: ACPClient;
  sent: string[];
  push(notification: ACPNotification): void;
} {
  const queued: ACPNotification[] = [];
  let wake: (() => void) | undefined;
  const sent: string[] = [];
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
    sendPrompt: (prompt: string) => {
      sent.push(prompt);
      return Promise.resolve();
    },
    cancel: () => {},
    notifications,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    onTurnEnd() {},
  };
  return {
    acp,
    sent,
    push(notification) {
      queued.push(notification);
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
  };
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function countPromptResent(sf: SessionFiles, sessionId: string): number {
  const text = fs.readFileSync(sf.getSessionPaths(sessionId).stream, 'utf8');
  return text.split('\n').filter((line) => line.includes('"type":"prompt_resent"')).length;
}

it('testResendProbeSingleTrigger', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 4 }),
      fc.constantFrom('router' as const, 'webhook' as const),
      fc.integer({ min: 0, max: 3 }),
      async (usageCount, source, extraPeriods) => {
        vi.useFakeTimers();
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-resend-props-'));
        const sf = createSessionFiles(rootDir);
        const db: Database = initDatabase(path.join(rootDir, 'agent-router.db'));
        const log = createLogger({ level: 'error', output: () => {} });
        const fake = fakeAcp();
        try {
          const mgr = createSessionManager({
            db,
            sessionFiles: sf,
            log,
            acpSpawner: () => fake.acp,
            sessionTimeout: {
              inactivityMinutes: 10,
              maxLifetimeMinutes: 120,
              gracePeriodAfterMergeSeconds: 60,
              turnEndCloseMinutes: 0,
            },
          });
          const handle = await mgr.createSession('do the task');
          await settle();

          await mgr.injectPrompt(handle.sessionId, 'retry me', source);
          await settle();

          // Usage and quota updates are not real events: they must not change the trigger count.
          for (let i = 0; i < usageCount; i++) {
            fake.push(usageUpdate);
            await settle();
          }

          await vi.advanceTimersByTimeAsync(PROBE_MS);
          await settle();
          expect(countPromptResent(sf, handle.sessionId)).toBe(1);
          expect(fake.sent).toEqual(['retry me', 'retry me']);

          // The second quiet period and later never resend again.
          await vi.advanceTimersByTimeAsync(extraPeriods * PROBE_MS);
          await settle();
          expect(countPromptResent(sf, handle.sessionId)).toBe(1);
          expect(fake.sent).toEqual(['retry me', 'retry me']);

          await mgr.shutdown();
        } finally {
          vi.useRealTimers();
          await db.shutdown();
          fs.rmSync(rootDir, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 100 },
  );
}, 120_000);
