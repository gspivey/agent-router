/**
 * Tier 1 tests: the turn-end close timer, armed and cancelled (papercuts W1
 * tasks 2.1 and 2.2, Requirements 1.1, 1.2, 1.4, 1.8, 1.17).
 *
 * The close timer is observed through the setTimeout / clearTimeout spies: its
 * delay is 6 minutes by default (360000 ms), 45 minutes when the final message
 * matches TURN_END_WAIT_MESSAGE_REGEX (2700000 ms), and `turnEndCloseMinutes`
 * otherwise. Firing (papercuts W1 task 5.1) is covered at the end of this file;
 * the earlier describe blocks observe arming and cancelling only, and use delays
 * shorter than the close timer, so no fire reaches completeSession there.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  createSessionManager,
  turnEndCloseReason,
  TURN_END_GITHUB_ERROR_MAX_RETRIES,
  type SessionManager,
  type SessionHandle,
} from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';
import type { VerifyResult, VerifySessionFn } from '../../src/verify-session.js';
import { isRetryableTermination } from '../../src/continuous-runner.js';

const SIX_MIN_MS = 6 * 60_000;
const FORTY_FIVE_MIN_MS = 45 * 60_000;

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let setSpy: MockInstance<typeof setTimeout>;
let clearSpy: MockInstance<typeof clearTimeout>;

beforeEach(() => {
  vi.useFakeTimers();
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-turn-end-t1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  setSpy = vi.spyOn(globalThis, 'setTimeout');
  clearSpy = vi.spyOn(globalThis, 'clearTimeout');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fake ACP client: a push-driven notification stream, a captured turn-end
// handler, and a sendPrompt that can be held in flight.
// ---------------------------------------------------------------------------

interface FakeAcp {
  acp: ACPClient;
  /** Prompt texts in delivery order. */
  sent: string[];
  /** When true, the next sendPrompt calls stay in flight until releaseHeld(). */
  control: { hold: boolean };
  push(notification: ACPNotification): void;
  /** Report a session/prompt response with the given stopReason. */
  endTurn(stopReason?: string): void;
  releaseHeld(): void;
}

function fakeAcp(options: { endTurnDuringStart?: boolean } = {}): FakeAcp {
  const queued: ACPNotification[] = [];
  let wake: (() => void) | undefined;
  const turnEndHandlers: Array<(stopReason: string | undefined) => void> = [];
  const sent: string[] = [];
  const control = { hold: false };
  const held: Array<() => void> = [];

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
    newSessionWithPrompt: () => {
      // A fast first turn can report its end before createSession registers the session.
      if (options.endTurnDuringStart === true) {
        for (const handler of turnEndHandlers) handler('end_turn');
      }
      return Promise.resolve('acp-1');
    },
    loadSession: () => Promise.resolve(),
    sendPrompt: (prompt: string) => {
      sent.push(prompt);
      if (!control.hold) return Promise.resolve();
      return new Promise<void>((resolve) => {
        held.push(resolve);
      });
    },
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
    sent,
    control,
    push(notification) {
      queued.push(notification);
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
    endTurn(stopReason = 'end_turn') {
      for (const handler of turnEndHandlers) handler(stopReason);
    },
    releaseHeld() {
      while (held.length > 0) held.shift()?.();
    },
  };
}

const chunk = (text: string): ACPNotification => ({
  method: 'session/update',
  params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } },
});
const toolCall: ACPNotification = {
  method: 'session/update',
  params: { update: { sessionUpdate: 'tool_call' } },
};
const thoughtChunk: ACPNotification = {
  method: 'session/update',
  params: { update: { sessionUpdate: 'agent_thought_chunk' } },
};
const usageUpdate: ACPNotification = { method: '_kiro.dev/metadata', params: {} };

/** Let the notification consumer and any queued promises run. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** Handles of every setTimeout call with the given delay, in call order. */
function armedHandles(delayMs: number): unknown[] {
  const handles: unknown[] = [];
  setSpy.mock.calls.forEach((call, index) => {
    if (call[1] === delayMs) handles.push(setSpy.mock.results[index]?.value);
  });
  return handles;
}

/** The most recent close-timer handle armed with the given delay. */
function lastArmed(delayMs: number): unknown {
  const handles = armedHandles(delayMs);
  return handles[handles.length - 1];
}

interface Setup {
  mgr: SessionManager;
  fake: FakeAcp;
  handle: SessionHandle;
}

async function startSession(
  turnEndCloseMinutes?: number,
  inactivityMinutes = 5,
  options: {
    endTurnDuringStart?: boolean;
    gracePeriodSeconds?: number;
    verify?: VerifySessionFn;
    verifyDeadlineMs?: number;
  } = {},
): Promise<Setup> {
  const fake = fakeAcp(options);
  const mgr = createSessionManager({
    db,
    sessionFiles: sf,
    log,
    acpSpawner: () => fake.acp,
    sessionTimeout: {
      inactivityMinutes,
      maxLifetimeMinutes: 120,
      gracePeriodAfterMergeSeconds: options.gracePeriodSeconds ?? 60,
      ...(turnEndCloseMinutes !== undefined ? { turnEndCloseMinutes } : {}),
    },
    ...(options.verify !== undefined ? { verify: options.verify } : {}),
    ...(options.verifyDeadlineMs !== undefined ? { verifyDeadlineMs: options.verifyDeadlineMs } : {}),
  });
  const handle = await mgr.createSession('do the task');
  await settle();
  return { mgr, fake, handle };
}

describe('the close timer arms at a turn end (papercuts W1 task 2.1, Requirements 1.1, 1.2, 1.4)', () => {
  it('testTurnEndCloseTimerStarts', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThan(0);
  });

  it('testTurnEndCloseTimerCancelled', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    fake.push(toolCall);
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testTurnEndCloseSchedulesDefaultMinutes', async () => {
    const { fake } = await startSession(3);
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(3 * 60_000).length).toBeGreaterThan(0);
    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('arms the close timer when the first turn ends before createSession registers the session', async () => {
    await startSession(6, 5, { endTurnDuringStart: true });

    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThan(0);
  });

  it('testSessionManagerReadsSixWhenUnset', async () => {
    const { fake } = await startSession(undefined);
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThan(0);
  });

  it('testTurnEndCloseSchedulesWaitMinutes', async () => {
    const { fake } = await startSession(6);
    // "still running" matches TURN_END_WAIT_MESSAGE_REGEX, anywhere in the text.
    fake.push(chunk('The build is still running, and I will check on it.'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(FORTY_FIVE_MIN_MS).length).toBeGreaterThan(0);
  });

  it('testAgentMessageRearmsTimer', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Working on it'));
    await settle();
    const first = lastArmed(SIX_MIN_MS);

    fake.push(chunk(' some more'));
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(first);
    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThanOrEqual(2);
  });

  it('testToolCallCancelsTimer', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Done'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    fake.push(toolCall);
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testThoughtChunkCancelsTimer', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Done'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    fake.push(thoughtChunk);
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testUsageUpdateDoesNotCancelCloseTimer', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Done'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    fake.push(usageUpdate);
    await settle();

    expect(clearSpy).not.toHaveBeenCalledWith(armed);
  });

  it('testEndTurnWithPendingPromptDoesNotArm', async () => {
    const { mgr, fake, handle } = await startSession(6);
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'first follow-up', 'webhook');
    await settle();
    // The first follow-up is in flight; a second one waits in the queue.
    void mgr.injectPrompt(handle.sessionId, 'second follow-up', 'webhook');
    await settle();
    const armedBefore = armedHandles(SIX_MIN_MS).length;

    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBe(armedBefore);
    fake.releaseHeld();
  });

  it('testNoArmFromChunkWhilePromptPending', async () => {
    const { mgr, fake, handle } = await startSession(6);
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'first follow-up', 'webhook');
    await settle();
    void mgr.injectPrompt(handle.sessionId, 'second follow-up', 'webhook');
    await settle();
    const armedBefore = armedHandles(SIX_MIN_MS).length;

    fake.push(chunk('The agent is still talking'));
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBe(armedBefore);
    fake.releaseHeld();
  });
});

describe('prompts cancel the close timer (papercuts W1 task 2.2, Requirements 1.8, 1.17)', () => {
  it('testDeliveredPromptCancelsCloseTimer', async () => {
    const { mgr, fake, handle } = await startSession(6);
    // A message matching the wait regex arms 45 minutes. A delivered prompt clears the
    // accumulated message, so the next turn end arms the default 6 minutes instead.
    fake.push(chunk('Still running in the background'));
    await settle();
    await mgr.injectPrompt(handle.sessionId, 'follow-up', 'webhook');
    await settle();
    const sixBefore = armedHandles(SIX_MIN_MS).length;
    const fortyFiveBefore = armedHandles(FORTY_FIVE_MIN_MS).length;

    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBe(sixBefore + 1);
    expect(armedHandles(FORTY_FIVE_MIN_MS).length).toBe(fortyFiveBefore);
  });

  it('testPromptEnqueuedCancelsArmedCloseTimer', async () => {
    const { mgr, fake, handle } = await startSession(6);
    fake.push(chunk('Done'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    void mgr.injectPrompt(handle.sessionId, 'new work', 'webhook');
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testResumePromptCancelsCloseTimer', async () => {
    // A resumed session's turn queue carries the same enqueue wiring as a new one.
    const fake = fakeAcp();
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: () => fake.acp,
      sessionTimeout: { inactivityMinutes: 5, maxLifetimeMinutes: 120, gracePeriodAfterMergeSeconds: 60, turnEndCloseMinutes: 6 },
    });
    const handle = await mgr.createSession('do the task');
    await settle();
    fake.push(chunk('Done'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    // ROUTER_RESUME_PROMPT is enqueued with source 'router' on a shutdown-marked resume.
    await handle.turnQueue.enqueue('resume prompt', 'router');
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testHungTurnWithQueuedPromptNeverCloses', async () => {
    // Inactivity is set long so only the close timer is under test here (task 3.1 suspends inactivity).
    const { mgr, fake, handle } = await startSession(6, 30);
    // Agent message arms the timer at minute 0.
    fake.push(chunk('Working through the task'));
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    // At minute 2 a webhook prompt queues behind the busy turn.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'webhook comment', 'webhook');
    await settle();
    void mgr.injectPrompt(handle.sessionId, 'second webhook', 'webhook');
    await settle();
    expect(clearSpy).toHaveBeenCalledWith(armed);

    // Minute 6 passes: the session is still running, not closed.
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 1);
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    fake.releaseHeld();
  });
});

describe('the close timer suspends inactivity and is cleared on every end path (papercuts W1 task 3.1, Requirements 1.7, 1.11, 1.15)', () => {
  it('testCloseTimerSuspendsInactivityTimer', async () => {
    const { mgr, fake, handle } = await startSession(6, 5);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
  });

  it('testArmingCloseTimerClearsPendingInactivityTimer', async () => {
    const { mgr, fake, handle } = await startSession(6, 5);
    // The notification at t=0 starts a 5-minute inactivity timer.
    fake.push(chunk('Task complete'));
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    // The turn ends at t=1 minute: arming clears that inactivity timer.
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(4 * 60_000);

    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
  });

  it('testUsageUpdateDoesNotRestartInactivityWhileSuspended', async () => {
    const { fake } = await startSession(6, 5);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();
    const fiveMinBefore = armedHandles(5 * 60_000).length;

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    fake.push(usageUpdate);
    await settle();

    expect(armedHandles(5 * 60_000).length).toBe(fiveMinBefore);
  });

  it('testKillWithArmedCloseTimerClearsIt', async () => {
    const { mgr, fake, handle } = await startSession(6);
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testShutdownClearsCloseTimer', async () => {
    const { mgr, fake } = await startSession(6);
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    await mgr.shutdown();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testCompleteSessionClearsCloseTimer', async () => {
    const { mgr, fake, handle } = await startSession(6);
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    await mgr.completeSession(handle.sessionId, 'merged');

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testCloseTimerNotArmedWhileCompleting', async () => {
    const { mgr, fake, handle } = await startSession(6);
    await mgr.completeSession(handle.sessionId, 'merged');
    const before = armedHandles(SIX_MIN_MS).length;

    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBe(before);
  });

  it('testNoCloseTimerArmedDuringGracePeriod', async () => {
    // The grace period (10 minutes) is longer than turnEndCloseMinutes (6).
    const { mgr, fake, handle } = await startSession(6, 5, { gracePeriodSeconds: 600 });
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await mgr.completeSession(handle.sessionId, 'merged');
    const before = armedHandles(SIX_MIN_MS).length;

    fake.push(chunk('Wrapping up'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBe(before);
  });
});

describe('the arm-time guards of the close timer (papercuts W1 task 4.1, Requirements 1.3, 1.5, 1.6, 1.19)', () => {
  const OPEN_PR = { repo: 'o/r', pr_number: 1, registered_at: 1 };
  const MERGED_PR = { repo: 'o/r', pr_number: 1, registered_at: 1, merged_at: 2 };
  const exceededQuota: ACPNotification = {
    method: 'quota/status_update',
    params: { pools: [{ meters: [{ status: 'exceeded' }] }] },
  };

  it('testTurnEndCloseRespectsDisabledConfig', async () => {
    const { fake } = await startSession(0);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(0)).toHaveLength(0);
  });

  it('testTurnEndCloseSkipsOnLimitRegex', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk("You've hit your usage limit for today."));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('testTurnEndCloseSkipsOnOpenPR', async () => {
    const { fake, handle } = await startSession(6);
    sf.updateMeta(handle.sessionId, { prs: [OPEN_PR] });
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('testTurnEndCloseArmsWhenAllPRsHaveMergedAt', async () => {
    const { fake, handle } = await startSession(6);
    sf.updateMeta(handle.sessionId, { prs: [MERGED_PR] });
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThan(0);
  });

  it('testChunkRearmDoesNotReadMeta', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Working on it'));
    await settle();
    fake.endTurn('end_turn');
    await settle();
    const readMeta = vi.spyOn(sf, 'readMeta');
    const before = armedHandles(SIX_MIN_MS).length;

    fake.push(chunk(' and done'));
    await settle();

    expect(readMeta).not.toHaveBeenCalled();
    expect(armedHandles(SIX_MIN_MS).length).toBeGreaterThan(before);
  });

  it('testRegisterPRCancelsArmedCloseTimer', async () => {
    const { fake, handle, mgr } = await startSession(6);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    await mgr.registerPR(handle.sessionId, 'o/r', 1);
    await settle();
    expect(clearSpy).toHaveBeenCalledWith(armed);

    const countAfterRegister = armedHandles(SIX_MIN_MS).length;
    fake.endTurn('end_turn');
    await settle();
    expect(armedHandles(SIX_MIN_MS)).toHaveLength(countAfterRegister);
  });

  it('testResumedSessionWithOpenPRDoesNotArmOnChunk', async () => {
    // A session whose meta already holds an unmerged PR (as after a daemon restart)
    // receives an agent message before any turn end: the open-PR state is filled lazily.
    const { fake, handle } = await startSession(6);
    sf.updateMeta(handle.sessionId, { prs: [OPEN_PR] });
    fake.push(chunk('Task complete'));
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('testTurnEndCloseSkipsWhenMetaUnreadable', async () => {
    const { fake } = await startSession(6);
    vi.spyOn(sf, 'readMeta').mockImplementation(() => {
      throw new Error('meta.json unreadable');
    });
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('testTurnEndCloseSkipsAfterQuotaExceeded', async () => {
    const { fake } = await startSession(6);
    fake.push(exceededQuota);
    await settle();
    fake.endTurn('end_turn');
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);
  });

  it('testQuotaExceededCancelsArmedTimer', async () => {
    const { fake } = await startSession(6);
    fake.push(chunk('Task complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();
    const armed = lastArmed(SIX_MIN_MS);

    fake.push(exceededQuota);
    await settle();

    expect(clearSpy).toHaveBeenCalledWith(armed);
  });

  it('testAgentMessageClearsQuotaExceeded', async () => {
    const { fake } = await startSession(6);
    fake.push(exceededQuota);
    await settle();
    expect(armedHandles(SIX_MIN_MS)).toHaveLength(0);

    fake.push(chunk('Task complete'));
    await settle();

    expect(armedHandles(SIX_MIN_MS)).toHaveLength(1);
  });
});

describe('the close timer fires and closes the session (papercuts W1 task 5.1, Requirements 1.9, 1.15, 1.18)', () => {
  const REASON_PREFIX = 'ended_without_report: ';
  const FIVE_MIN_MS = 5 * 60_000;

  it('turnEndCloseReason cuts by code point and reports (empty) for blank text', () => {
    expect(turnEndCloseReason('😀'.repeat(200))).toBe(`${REASON_PREFIX}${'😀'.repeat(160)}`);
    expect(turnEndCloseReason(' \n\t\n')).toBe(`${REASON_PREFIX}(empty)`);
  });

  it('testTurnEndCloseTimerFiresAtCorrectTime', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS - 1);
    expect(complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(handle.sessionId, `${REASON_PREFIX}Task complete`);
  });

  it('testTurnEndCloseTimerFiresWithTruncatedDetail', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('a'.repeat(200)));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).toHaveBeenCalledWith(handle.sessionId, `${REASON_PREFIX}${'a'.repeat(160)}`);
  });

  it('testTurnEndCloseEmptyFinalMessageDetail', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).toHaveBeenCalledWith(handle.sessionId, `${REASON_PREFIX}(empty)`);
  });

  it('testTurnEndCloseDetailIsFirstNonEmptyLine', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('\n   \nTask complete\nsecond line'));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).toHaveBeenCalledWith(handle.sessionId, `${REASON_PREFIX}Task complete`);
  });

  it('testFinalMessageJoinsChunks', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task '));
    fake.push(chunk('complete'));
    await settle();
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).toHaveBeenCalledWith(handle.sessionId, `${REASON_PREFIX}Task complete`);
  });

  it('testLateCloseTimerFireIsNoOp', async () => {
    // Regression guard: a session that ends by another path clears its armed close timer,
    // so the timer cannot fire for a removed session and reach completeSession.
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');
    complete.mockClear();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).not.toHaveBeenCalled();
  });

  it('testGraceLongerThanCloseTimerFiresNothing', async () => {
    // Regression guard: the grace period (10 minutes) outlasts turnEndCloseMinutes (6); the
    // close timer must not call completeSession a second time.
    const { mgr, fake, handle } = await startSession(6, 5, { gracePeriodSeconds: 600 });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await mgr.completeSession(handle.sessionId, 'merged');
    expect(complete).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS + 60_000);

    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('testCompleteSessionRejectionIsCaught', async () => {
    // The fire's own verify reports no_prs, so the handler calls completeSession; that call's
    // verify reports github_error, so completeSession rejects with "GitHub verification failed".
    let calls = 0;
    const verify: VerifySessionFn = () => {
      calls += 1;
      return Promise.resolve(
        calls === 1 ? { verified: false, reason: 'no_prs' } : { verified: false, reason: 'github_error', error: 'boom' },
      );
    };
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const logError = vi.spyOn(log, 'error');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    // The fire rejects inside the handler: it must be logged, not left unhandled.
    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    expect(logError).toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    // Papercuts W1 task 7.1: a `GitHub verification failed` rejection counts as github_error, so the
    // close timer is re-armed with its original six-minute duration (not the inactivity resume).
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore + 1);
  });
});

describe('the close timer handles retryable verify outcomes at fire time (papercuts W1 task 7.1, Requirements 1.12, 1.13, 1.16, 1.18)', () => {
  const FIVE_MIN_MS = 5 * 60_000;
  const OPEN_PR: VerifyResult = { verified: false, reason: 'prs_still_open', open_prs: [{ repo: 'o/r', pr_number: 1 }] };
  const GITHUB_ERROR: VerifyResult = { verified: false, reason: 'github_error', error: 'boom' };

  it('testFireTimeOpenPRResumesInactivityTimer', async () => {
    const verify: VerifySessionFn = () => Promise.resolve({ ...OPEN_PR });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    // Not closed, the close timer is cancelled (not re-armed), and the inactivity timer resumes.
    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore);
    expect(armedHandles(FIVE_MIN_MS).length).toBeGreaterThan(inactivityBefore);
  });

  it('testFireTimeOpenPRsErrorResumesInactivityTimer', async () => {
    // The fire's own verify reports no_prs, so the handler calls completeSession; that call's
    // verify reports an open PR, so completeSession throws OpenPRsError.
    let calls = 0;
    const verify: VerifySessionFn = () => {
      calls += 1;
      return Promise.resolve(calls === 1 ? { verified: false, reason: 'no_prs' } : { ...OPEN_PR });
    };
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore);
    expect(armedHandles(FIVE_MIN_MS).length).toBeGreaterThan(inactivityBefore);
  });

  it('testFireTimeGithubErrorRearmsTimer', async () => {
    const verify: VerifySessionFn = () => Promise.resolve({ ...GITHUB_ERROR });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    const logWarn = vi.spyOn(log, 'warn');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    // The error is logged, the session is not closed, and the close timer is re-armed with the
    // original six-minute duration while the inactivity timer stays suspended.
    expect(logWarn).toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore + 1);
    expect(armedHandles(FIVE_MIN_MS).length).toBe(inactivityBefore);
  });

  it('testFireTimeGithubErrorResumesInactivityAfterLimit', async () => {
    let calls = 0;
    const verify: VerifySessionFn = () => {
      calls += 1;
      return Promise.resolve({ ...GITHUB_ERROR });
    };
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    // Four fires: three re-arms, then the fourth error reaches the limit.
    for (let fire = 0; fire < TURN_END_GITHUB_ERROR_MAX_RETRIES + 1; fire += 1) {
      await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
      await settle();
    }

    expect(calls).toBe(TURN_END_GITHUB_ERROR_MAX_RETRIES + 1);
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    // Each fire-time re-arm is one new six-minute timer; the limit's fire arms none.
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore + TURN_END_GITHUB_ERROR_MAX_RETRIES);
    expect(armedHandles(FIVE_MIN_MS).length).toBeGreaterThan(inactivityBefore);
  });

  it('testGithubErrorRetryCountResets', async () => {
    const verify: VerifySessionFn = () => Promise.resolve({ ...GITHUB_ERROR });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    // Use up the retries: three re-arms.
    for (let fire = 0; fire < TURN_END_GITHUB_ERROR_MAX_RETRIES; fire += 1) {
      await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
      await settle();
    }

    // A real agent event cancels the re-armed timer, which resets the consecutive-retry count.
    fake.push(chunk('More work'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    // Without the reset this error would be the fourth and would resume inactivity instead.
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore + 1);
    expect(armedHandles(FIVE_MIN_MS).length).toBe(inactivityBefore);
  });

  it('testVerifyDeadlineCountsAsGithubError', async () => {
    // A verify that never settles: the race against verifyDeadlineMs resolves as github_error.
    const verify: VerifySessionFn = () => new Promise<VerifyResult>(() => undefined);
    const { mgr, fake, handle } = await startSession(6, 5, { verify, verifyDeadlineMs: 1_000 });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const closeBefore = armedHandles(SIX_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS + 1_000);
    await settle();

    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    expect(armedHandles(SIX_MIN_MS).length).toBe(closeBefore + 1);
  });
});

describe('the close timer handles terminal verify outcomes at fire time (papercuts W1 task 6.1, Requirements 1.8, 1.14, 1.16, 1.17)', () => {
  const REASON = 'ended_without_report: Task complete';
  const FIVE_MIN_MS = 5 * 60_000;

  /**
   * A verify whose first call stays pending until release() and whose later calls resolve
   * `no_prs`, so the completeSession that a close may reach through verify settles at once.
   */
  function gatedVerify(): { verify: VerifySessionFn; release(result: VerifyResult): void } {
    let resolveFirst: ((result: VerifyResult) => void) | undefined;
    let first = true;
    const verify: VerifySessionFn = () => {
      if (!first) return Promise.resolve({ verified: false, reason: 'no_prs' });
      first = false;
      return new Promise<VerifyResult>((resolve) => {
        resolveFirst = resolve;
      });
    };
    return {
      verify,
      release(result) {
        resolveFirst?.(result);
      },
    };
  }

  it('testFireTimeVerifiedMergedGoesThroughHandleVerifiedMerged', async () => {
    const verify: VerifySessionFn = () => Promise.resolve({ verified: true, termination_reason: 'merged' });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const handleMerged = vi.spyOn(mgr, 'handleVerifiedMerged');
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    expect(handleMerged).toHaveBeenCalledWith(handle.sessionId);
    expect(complete).toHaveBeenCalledWith(handle.sessionId, 'merged');
    // The session ends through completeSession's 60-second grace period, not at once.
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(mgr.getActiveSession(handle.sessionId)).toBeNull();
  });

  it('testFireTimeVerifiedClosedWithoutMergeCleansUpDirectly', async () => {
    const verify: VerifySessionFn = () =>
      Promise.resolve({ verified: true, termination_reason: 'closed_without_merge' });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const handleMerged = vi.spyOn(mgr, 'handleVerifiedMerged');
    const complete = vi.spyOn(mgr, 'completeSession');
    const kill = vi.spyOn(fake.acp, 'kill');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    // No handleVerifiedMerged (it would record a `merged` stream entry) and no completeSession:
    // the session is removed at once and its agent killed.
    expect(handleMerged).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).toBeNull();
    expect(kill).toHaveBeenCalled();
  });

  it('testFireTimeUnknownSessionCancelsTimer', async () => {
    const verify: VerifySessionFn = () => Promise.resolve({ verified: false, reason: 'unknown_session' });
    const { mgr, fake, handle } = await startSession(6, 5, { verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);
    await settle();

    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    // Take no further close action, and the suspended inactivity timer resumes.
    expect(armedHandles(FIVE_MIN_MS).length).toBeGreaterThan(inactivityBefore);
  });

  it('testUnwiredVerifyCallsCompleteSession', async () => {
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(handle.sessionId, REASON);
  });

  it('testEventDuringFireTimeVerifyAbortsClose', async () => {
    const gate = gatedVerify();
    const { mgr, fake, handle } = await startSession(6, 5, { verify: gate.verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await vi.advanceTimersByTimeAsync(SIX_MIN_MS); // fires; verify is pending
    fake.push(chunk('more'));
    await settle(); // the event arrives while verify is pending and re-arms the close timer
    gate.release({ verified: false, reason: 'no_prs' });
    await settle();

    // The fired close is abandoned: no completeSession, and no second close timer from it.
    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    // Only the timer the event armed remains: it fires six minutes later with the new message.
    await vi.advanceTimersByTimeAsync(SIX_MIN_MS - 1);
    expect(complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(handle.sessionId, `ended_without_report: Task completemore`);
  });

  it('testEnqueueDuringFireTimeVerifyAbortsClose', async () => {
    const gate = gatedVerify();
    const { mgr, fake, handle } = await startSession(6, 5, { verify: gate.verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await vi.advanceTimersByTimeAsync(SIX_MIN_MS); // fires; verify is pending
    await mgr.injectPrompt(handle.sessionId, 'follow-up', 'cli');
    await settle();
    const inactivityBefore = armedHandles(FIVE_MIN_MS).length;

    gate.release({ verified: false, reason: 'no_prs' });
    await settle();

    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).not.toBeNull();
    // The abort resumes the inactivity timer once the enqueue's own transition has run.
    expect(armedHandles(FIVE_MIN_MS).length).toBeGreaterThan(inactivityBefore);
  });

  it('testRemovedDuringFireTimeVerifyReturns', async () => {
    const gate = gatedVerify();
    const { mgr, fake, handle } = await startSession(6, 5, { verify: gate.verify });
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    await vi.advanceTimersByTimeAsync(SIX_MIN_MS); // fires; verify is pending
    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');
    complete.mockClear();

    gate.release({ verified: false, reason: 'no_prs' });
    await expect(settle()).resolves.toBeUndefined();

    expect(complete).not.toHaveBeenCalled();
    expect(mgr.getActiveSession(handle.sessionId)).toBeNull();
  });
});

describe('the reference scenario closes a turn-ended session (papercuts W1 task 8.2, Requirements 1.9, 1.10)', () => {
  it('testReferenceScenarioTurnEndClose', async () => {
    // Reference scenario: the session starts, the agent finishes its turn with stopReason
    // "end_turn" and final message "Task complete", no prompt is injected, turnEndCloseMinutes is 6.
    const { mgr, fake, handle } = await startSession(6);
    const complete = vi.spyOn(mgr, 'completeSession');
    fake.push(chunk('Task complete'));
    fake.endTurn('end_turn');
    await settle();
    expect(fake.sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(SIX_MIN_MS - 1);
    expect(complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(handle.sessionId, 'ended_without_report: Task complete');
    // The continuous runner retries that end like a timeout (Requirement 1.10).
    expect(isRetryableTermination('ended_without_report: Task complete')).toBe(true);
  });
});
