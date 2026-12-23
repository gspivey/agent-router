/**
 * Tier 1 tests: turn queue delivery and enqueue hooks (papercuts W1 task 2.2, C1).
 *
 * createTurnQueue gains two optional callbacks: onDeliver runs immediately before
 * acp.sendPrompt for every prompt, and onEnqueue runs straight after the pending
 * count is incremented. The session manager uses them to cancel the turn-end close
 * timer when a prompt is queued and again when the queue delivers it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createTurnQueue } from '../../src/turn-queue.js';
import { createSessionFiles, type SessionFiles, type PromptSource } from '../../src/session-files.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient } from '../../src/acp.js';

let rootDir: string;
let sf: SessionFiles;
let log: Logger;
const SESSION_ID = 'queue-hooks-session';

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-queue-on-deliver-t1-'));
  sf = createSessionFiles(rootDir);
  sf.createSession(SESSION_ID, 'seed prompt');
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** ACP double whose sendPrompt records each prompt and resolves immediately. */
function recordingAcp(events: string[]): ACPClient {
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('acp-1'),
    newSessionWithPrompt: () => Promise.resolve('acp-1'),
    loadSession: () => Promise.resolve(),
    sendPrompt: (prompt: string) => {
      events.push(`send:${prompt}`);
      return Promise.resolve();
    },
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  };
}

describe('turn queue delivery hook (papercuts W1 task 2.2, Requirements 1.8, 1.17)', () => {
  it('testOnDeliverCalledBeforeSendPromptForEverySource', async () => {
    const events: string[] = [];
    const queue = createTurnQueue(
      recordingAcp(events),
      sf,
      SESSION_ID,
      log,
      (source: PromptSource) => {
        events.push(`deliver:${source}`);
      },
    );

    const sources: PromptSource[] = ['router', 'webhook', 'cli', 'cron'];
    for (const source of sources) {
      await queue.enqueue(`prompt-${source}`, source);
    }

    expect(events).toEqual([
      'deliver:router',
      'send:prompt-router',
      'deliver:webhook',
      'send:prompt-webhook',
      'deliver:cli',
      'send:prompt-cli',
      'deliver:cron',
      'send:prompt-cron',
    ]);
  });

  it('testOnEnqueueCountsPendingBeforeCallback', async () => {
    const events: string[] = [];
    const seenPending: number[] = [];
    let queue: ReturnType<typeof createTurnQueue> | undefined;
    const acp = recordingAcp(events);
    queue = createTurnQueue(acp, sf, SESSION_ID, log, undefined, () => {
      seenPending.push(queue?.pending() ?? -1);
    });

    // Both enqueues happen synchronously, before either prompt is delivered.
    const first = queue.enqueue('one', 'webhook');
    const second = queue.enqueue('two', 'webhook');
    await Promise.all([first, second]);

    expect(seenPending).toEqual([1, 2]);
  });

  it('does not call onEnqueue for an enqueue rejected by a drained queue', async () => {
    const events: string[] = [];
    let enqueueCalls = 0;
    const queue = createTurnQueue(recordingAcp(events), sf, SESSION_ID, log, undefined, () => {
      enqueueCalls++;
    });

    await queue.drain();
    await expect(queue.enqueue('late', 'router')).rejects.toThrow('Session draining');
    expect(enqueueCalls).toBe(0);
  });
});
