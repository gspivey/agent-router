/**
 * Tier 1 tests: the resend probe is armed when the queue delivers an injected prompt, cancelled
 * by a real agent event, and suspends the inactivity timer (papercuts W1 task 10.1, C3;
 * Requirements 3.1, 3.6, 3.7, 3.9).
 *
 * The probe's first-period timer is 5 minutes (PROMPT_RESEND_TIMEOUT_MINUTES). The inactivity
 * timer is set to 10 minutes here so that the two delays never share a setTimeout value.
 * Resend (task 12.1) and the second quiet period are covered by later tasks; the first-period
 * end here only stops the probe and resumes the inactivity timer.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager, PROMPT_RESEND_TIMEOUT_MINUTES, type SessionManager, type SessionHandle } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

const PROBE_MS = PROMPT_RESEND_TIMEOUT_MINUTES * 60_000;
const INACTIVITY_MS = 10 * 60_000;
const ROUTER_RESUME_PROMPT =
  'The daemon restarted while you were working. Check `git status` in your worktree and continue the current item.';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let setSpy: MockInstance<typeof setTimeout>;
let clearSpy: MockInstance<typeof clearTimeout>;

beforeEach(() => {
  vi.useFakeTimers();
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-resend-t1-'));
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
// Fake ACP client: push-driven notifications, a sendPrompt that can be held in flight.
// ---------------------------------------------------------------------------

interface FakeAcp {
  acp: ACPClient;
  sent: string[];
  control: { hold: boolean; rejectNextSend: boolean };
  push(notification: ACPNotification): void;
  releaseHeld(): void;
  cancelCount(): number;
}

function fakeAcp(): FakeAcp {
  const queued: ACPNotification[] = [];
  let wake: (() => void) | undefined;
  const sent: string[] = [];
  const control = { hold: false, rejectNextSend: false };
  const held: Array<() => void> = [];
  let cancels = 0;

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
      if (control.rejectNextSend) {
        control.rejectNextSend = false;
        return Promise.reject(new Error('send failed'));
      }
      if (!control.hold) return Promise.resolve();
      return new Promise<void>((resolve) => {
        held.push(resolve);
      });
    },
    cancel: () => {
      cancels += 1;
    },
    notifications,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
    onTurnEnd() {},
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
    releaseHeld() {
      while (held.length > 0) held.shift()?.();
    },
    cancelCount() {
      return cancels;
    },
  };
}

/** Parsed stream.log entries of a session, in write order. */
function streamEntries(sessionId: string): Array<Record<string, unknown>> {
  const text = fs.readFileSync(sf.getSessionPaths(sessionId).stream, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const entry: Record<string, unknown> = JSON.parse(line);
      return entry;
    });
}

function entriesOfType(sessionId: string, type: string): Array<Record<string, unknown>> {
  return streamEntries(sessionId).filter((entry) => entry.type === type);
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

/** The most recent handle armed with the given delay. */
function lastArmed(delayMs: number): unknown {
  const handles = armedHandles(delayMs);
  return handles[handles.length - 1];
}

function wasCleared(handle: unknown): boolean {
  return clearSpy.mock.calls.some((call) => call[0] === handle);
}

interface Setup {
  mgr: SessionManager;
  fake: FakeAcp;
  handle: SessionHandle;
}

async function startSession(): Promise<Setup> {
  const fake = fakeAcp();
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
  return { mgr, fake, handle };
}

/** Plant an active session on disk, for the resume test. */
function plantSession(sessionId: string, extra: Partial<SessionMeta>): void {
  const paths = sf.createSession(sessionId, 'Test prompt');
  const meta: SessionMeta = {
    session_id: sessionId,
    original_prompt: 'Test prompt',
    status: 'active',
    created_at: Math.floor(Date.now() / 1000) - 60,
    completed_at: null,
    prs: [],
    ...extra,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
}

describe('the probe arms when the queue delivers a router prompt (papercuts W1 task 10.1, Requirement 3.1)', () => {
  it('testResendProbeStarts', async () => {
    const { mgr, fake, handle } = await startSession();
    const before = armedHandles(PROBE_MS).length;

    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    expect(fake.sent).toEqual(['retry me']);
    expect(armedHandles(PROBE_MS).length).toBe(before + 1);
  });

  it('testCliPromptDoesNotArmResendProbe', async () => {
    const { mgr, handle } = await startSession();
    const before = armedHandles(PROBE_MS).length;

    await mgr.injectPrompt(handle.sessionId, 'typed by hand', 'cli');
    await settle();

    expect(armedHandles(PROBE_MS).length).toBe(before);
  });

  it('testWebhookPromptArmsResendProbe', async () => {
    const { mgr, handle } = await startSession();
    const before = armedHandles(PROBE_MS).length;

    await mgr.injectPrompt(handle.sessionId, 'from a webhook', 'webhook');
    await settle();

    expect(armedHandles(PROBE_MS).length).toBe(before + 1);
  });
});

describe('the probe is cancelled by a real agent event (Requirement 3.6)', () => {
  it('testResendProbeStaysArmedWithoutEvents', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    // Nothing has answered the prompt yet, so the probe must not be cancelled.
    expect(wasCleared(probe)).toBe(false);
  });

  it('testResendProbeCancelsOnAgentResponse', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    fake.push(chunk('on it'));
    await settle();

    expect(wasCleared(probe)).toBe(true);
  });

  it('testResendProbeCancelsOnToolCall', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    fake.push(toolCall);
    await settle();

    expect(wasCleared(probe)).toBe(true);
  });

  it('testResendProbeCountsThoughtChunksAsActivity', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    fake.push(thoughtChunk);
    await settle();

    expect(wasCleared(probe)).toBe(true);
  });

  it('testResendProbeIgnoresUsageUpdates', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    fake.push(usageUpdate);
    await settle();

    expect(wasCleared(probe)).toBe(false);
  });
});

describe('the probe waits for delivery and suspends the inactivity timer (Requirements 3.7, 3.9)', () => {
  it('testResendProbeNotArmedWhileQueueBusy', async () => {
    const { mgr, fake, handle } = await startSession();
    fake.control.hold = true;

    // The first prompt is in flight and held; the second waits behind it.
    void mgr.injectPrompt(handle.sessionId, 'first', 'router');
    await settle();
    const afterFirst = armedHandles(PROBE_MS).length;
    void mgr.injectPrompt(handle.sessionId, 'second', 'router');
    await settle();

    expect(fake.sent).toEqual(['first']);
    expect(armedHandles(PROBE_MS).length).toBe(afterFirst);

    // Once the first turn ends, the second is delivered and its probe arms.
    fake.control.hold = false;
    fake.releaseHeld();
    await settle();

    expect(fake.sent).toEqual(['first', 'second']);
    expect(armedHandles(PROBE_MS).length).toBe(afterFirst + 1);
  });

  it('testArmingProbeClearsPendingInactivityTimer', async () => {
    const { mgr, fake, handle } = await startSession();
    // An agent notification resets the inactivity timer; delivery does not.
    fake.push(chunk('working'));
    await settle();
    const pendingInactivity = lastArmed(INACTIVITY_MS);

    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    expect(wasCleared(pendingInactivity)).toBe(true);
  });

  it('testResendProbeSuspendsInactivityWhileArmed', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const armedBefore = armedHandles(INACTIVITY_MS).length;

    // A usage update would normally reset the inactivity timer; while the probe is armed it does not.
    fake.push(usageUpdate);
    await settle();

    expect(armedHandles(INACTIVITY_MS).length).toBe(armedBefore);
  });

  it('testResendProbeSuspendsInactivityTimer (first period end keeps it suspended)', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const armedBefore = armedHandles(INACTIVITY_MS).length;

    // The first period ends and the probe resends (task 12.1). The inactivity timer stays
    // suspended through the resend and the second quiet period, so it is not re-armed here.
    await vi.advanceTimersByTimeAsync(PROBE_MS);

    expect(armedHandles(INACTIVITY_MS).length).toBe(armedBefore);
  });
});

describe('the probe fires once: resend, stream event, second period, drop (papercuts W1 task 12.1, Requirements 3.1, 3.2, 3.3, 3.5, 3.8, 3.10)', () => {
  it('testResendProbeTriggersOnce', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(fake.sent).toEqual(['retry me', 'retry me']);

    // The second quiet period must not resend again.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(fake.sent).toEqual(['retry me', 'retry me']);
    await mgr.shutdown();
  });

  it('testResendProbeWritesStreamEvent', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    await vi.advanceTimersByTimeAsync(PROBE_MS);

    const resent = entriesOfType(handle.sessionId, 'prompt_resent');
    expect(resent.length).toBe(1);
    expect(resent[0]?.source).toBe('router');
    expect(typeof resent[0]?.promptId).toBe('string');
    expect(typeof resent[0]?.ts).toBe('string');
    await mgr.shutdown();
  });

  it('testResendProbeCancelsInFlightTurn', async () => {
    const { mgr, fake, handle } = await startSession();
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'stuck', 'router');
    await settle();
    expect(fake.cancelCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(PROBE_MS);

    expect(fake.cancelCount()).toBe(1);
    // Free the held turn so shutdown can drain the queue.
    fake.control.hold = false;
    fake.releaseHeld();
    await mgr.shutdown();
  });

  it('testResendWaitsForCancelledTurnToFreeTheQueue', async () => {
    const { mgr, fake, handle } = await startSession();
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'stuck', 'router');
    await settle();

    await vi.advanceTimersByTimeAsync(PROBE_MS);
    // The resend is enqueued but cannot be delivered while the cancelled turn is still in flight.
    expect(fake.sent).toEqual(['stuck']);
    expect(entriesOfType(handle.sessionId, 'prompt_resent').length).toBe(1);

    fake.control.hold = false;
    fake.releaseHeld();
    await settle();
    expect(fake.sent).toEqual(['stuck', 'stuck']);
    await mgr.shutdown();
  });

  it('testResendProbeWritesPromptDroppedAfterSecondQuietPeriod', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    await vi.advanceTimersByTimeAsync(2 * PROBE_MS);

    const resent = entriesOfType(handle.sessionId, 'prompt_resent');
    const dropped = entriesOfType(handle.sessionId, 'prompt_dropped');
    expect(resent.length).toBe(1);
    expect(dropped.length).toBe(1);
    expect(dropped[0]?.source).toBe('router');
    expect(dropped[0]?.promptId).toBe(resent[0]?.promptId);
    await mgr.shutdown();
  });

  it('testHungTurnIgnoringCancelDropsAfterSecondPeriod', async () => {
    const { mgr, fake, handle } = await startSession();
    fake.control.hold = true;
    void mgr.injectPrompt(handle.sessionId, 'stuck', 'router');
    await settle();
    const inactivityBefore = armedHandles(INACTIVITY_MS).length;

    // The agent ignores session/cancel, so the resend is never delivered.
    await vi.advanceTimersByTimeAsync(2 * PROBE_MS);

    expect(fake.cancelCount()).toBe(1);
    expect(fake.sent).toEqual(['stuck']);
    expect(entriesOfType(handle.sessionId, 'prompt_dropped').length).toBe(1);
    // Dropping resumes the inactivity timer.
    expect(armedHandles(INACTIVITY_MS).length).toBe(inactivityBefore + 1);
    // Free the held turn so shutdown can drain the queue.
    fake.control.hold = false;
    fake.releaseHeld();
    await mgr.shutdown();
  });

  it('testResendProbeEnqueueRejectionWritesPromptDropped', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const inactivityBefore = armedHandles(INACTIVITY_MS).length;

    // The resend's delivery fails, so its enqueue rejects.
    fake.control.rejectNextSend = true;
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    for (let i = 0; i < 5; i++) await settle();

    expect(entriesOfType(handle.sessionId, 'prompt_dropped').length).toBe(1);
    expect(armedHandles(INACTIVITY_MS).length).toBe(inactivityBefore + 1);
    // The probe has stopped: the second period is gone and nothing more is sent.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(entriesOfType(handle.sessionId, 'prompt_dropped').length).toBe(1);
    await mgr.shutdown();
  });

  it('testResendDeliveryDoesNotArmSecondProbe', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probesBefore = armedHandles(PROBE_MS).length;

    // The resend is delivered at once. Only the probe's own second-period timer is armed.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    await settle();

    expect(armedHandles(PROBE_MS).length).toBe(probesBefore + 1);
    await mgr.shutdown();
  });

  it('testResendUsesRouterSource', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'from a webhook', 'webhook');
    await settle();

    await vi.advanceTimersByTimeAsync(PROBE_MS);

    expect(fake.sent).toEqual(['from a webhook', 'from a webhook']);
    // The session's own creation prompt is a cli prompt; only the injected pair is compared.
    const injected = entriesOfType(handle.sessionId, 'prompt_injected')
      .map((entry) => entry.prompt_source)
      .filter((source) => source !== 'cli');
    expect(injected).toEqual(['webhook', 'router']);
    await mgr.shutdown();
  });

  it('testLateProbeFireIsNoOp', async () => {
    const { mgr, fake, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();

    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');
    await vi.advanceTimersByTimeAsync(2 * PROBE_MS);

    expect(fake.sent).toEqual(['retry me']);
    expect(fake.cancelCount()).toBe(0);
    expect(entriesOfType(handle.sessionId, 'prompt_resent').length).toBe(0);
    expect(entriesOfType(handle.sessionId, 'prompt_dropped').length).toBe(0);
  });
});

describe('only router and webhook prompts are probed (papercuts W1 task 12.2, Requirements 3.4, 3.7)', () => {
  it('testResendProbeExcludedFromAgentInitiatedPrompts', async () => {
    const { mgr, handle } = await startSession();
    const before = armedHandles(PROBE_MS).length;

    for (const source of ['cron', 'mcp', 'web'] as const) {
      await mgr.injectPrompt(handle.sessionId, `from ${source}`, source);
      await settle();
    }

    expect(armedHandles(PROBE_MS).length).toBe(before);
    await mgr.shutdown();
  });
});

describe('the resume prompt arms the probe (Requirement 3.7, Q8)', () => {
  it('testResumePromptArmsResendProbe', async () => {
    plantSession('sess-resume-probe', { kiro_session_id: 'acp-1', shutdown_at: 1000 });
    const fake = fakeAcp();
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

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 1, terminated: 0 });

    await vi.waitFor(() => {
      expect(fake.sent).toEqual([ROUTER_RESUME_PROMPT]);
    });
    expect(armedHandles(PROBE_MS).length).toBeGreaterThan(0);
    await mgr.shutdown();
  });
});

describe('every end path clears the probe and no probe arms while completing (papercuts W1 task 11.1, Requirements 3.10, 1.7)', () => {
  it('testKillWithArmedProbeClearsIt', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);
    const inactivityBefore = armedHandles(INACTIVITY_MS).length;

    await mgr.terminateSession(handle.sessionId, 'killed_by_operator');

    expect(wasCleared(probe)).toBe(true);
    // A probe that was cleared must not resume the inactivity timer after the kill.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(armedHandles(INACTIVITY_MS).length).toBe(inactivityBefore);
  });

  it('testShutdownClearsResendProbe', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);

    await mgr.shutdown();

    expect(wasCleared(probe)).toBe(true);
  });

  it('testCompleteSessionClearsResendProbe', async () => {
    const { mgr, handle } = await startSession();
    await mgr.injectPrompt(handle.sessionId, 'retry me', 'router');
    await settle();
    const probe = lastArmed(PROBE_MS);
    const inactivityBefore = armedHandles(INACTIVITY_MS).length;

    await mgr.completeSession(handle.sessionId, 'merged');

    expect(wasCleared(probe)).toBe(true);
    // The grace period replaces the inactivity timer; the cleared probe must not resume it.
    await vi.advanceTimersByTimeAsync(PROBE_MS);
    expect(armedHandles(INACTIVITY_MS).length).toBe(inactivityBefore);
    await mgr.shutdown();
  });

  it('testProbeNotArmedWhileCompleting', async () => {
    const { mgr, handle } = await startSession();
    await mgr.completeSession(handle.sessionId, 'merged');
    const before = armedHandles(PROBE_MS).length;

    // The session is in its grace period; a router prompt delivered now must not arm a probe.
    await mgr.injectPrompt(handle.sessionId, 'too late', 'router');
    await settle();

    expect(armedHandles(PROBE_MS).length).toBe(before);
    await mgr.shutdown();
  });
});
