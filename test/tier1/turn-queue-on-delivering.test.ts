/**
 * Tier 1 tests: the per-call onDelivering hook of the turn queue (papercuts W1 task 10.1, C3).
 *
 * enqueue gains an optional fourth parameter, after prompt, source and the optional actor.
 * It runs immediately before acp.sendPrompt, so a caller can start watching a prompt only
 * once it is the in-flight turn. It is per call, unlike the queue-level onDeliver.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createTurnQueue } from '../../src/turn-queue.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient } from '../../src/acp.js';

let rootDir: string;
let sf: SessionFiles;
let log: Logger;
const SESSION_ID = 'on-delivering-session';

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-queue-on-delivering-t1-'));
  sf = createSessionFiles(rootDir);
  sf.createSession(SESSION_ID, 'seed prompt');
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** ACP double that records each sendPrompt; each call resolves when `resolvers` is released. */
function recordingAcp(events: string[], hold: { on: boolean; resolvers: Array<() => void> }): ACPClient {
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('acp-1'),
    newSessionWithPrompt: () => Promise.resolve('acp-1'),
    loadSession: () => Promise.resolve(),
    sendPrompt: (prompt: string) => {
      events.push(`send:${prompt}`);
      if (!hold.on) return Promise.resolve();
      return new Promise<void>((resolve) => {
        hold.resolvers.push(resolve);
      });
    },
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  };
}

describe('turn queue per-call delivering hook (papercuts W1 task 10.1, C3)', () => {
  it('testOnDeliveringCalledBeforeSendPrompt', async () => {
    const events: string[] = [];
    const queue = createTurnQueue(recordingAcp(events, { on: false, resolvers: [] }), sf, SESSION_ID, log);

    await queue.enqueue('watch me', 'router', undefined, () => events.push('delivering'));

    expect(events).toEqual(['delivering', 'send:watch me']);
  });

  it('testOnDeliveringIsTheFourthParameterAfterActor', async () => {
    const events: string[] = [];
    const queue = createTurnQueue(recordingAcp(events, { on: false, resolvers: [] }), sf, SESSION_ID, log);

    // With an actor in the third position the callback must still be the fourth argument:
    // a misplaced callback would throw "not a function" and the prompt would not be sent.
    await queue.enqueue('with actor', 'webhook', 'alice', () => events.push('delivering'));

    expect(events).toEqual(['delivering', 'send:with actor']);
  });

  it('testOnDeliveringNotCalledWhileQueuedBehindBusyTurn', async () => {
    const events: string[] = [];
    const hold = { on: true, resolvers: [] as Array<() => void> };
    const queue = createTurnQueue(recordingAcp(events, hold), sf, SESSION_ID, log);

    const first = queue.enqueue('first', 'router');
    const second = queue.enqueue('second', 'router', undefined, () => events.push('second-delivering'));

    // Let the first turn start and stay in flight.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(['send:first']);

    hold.on = false;
    hold.resolvers.shift()?.();
    await first;
    await second;

    expect(events).toEqual(['send:first', 'second-delivering', 'send:second']);
  });

  it('testOnDeliveringNotCalledForPromptWithoutCallback', async () => {
    const events: string[] = [];
    const queue = createTurnQueue(recordingAcp(events, { on: false, resolvers: [] }), sf, SESSION_ID, log);

    await queue.enqueue('plain', 'cli');

    expect(events).toEqual(['send:plain']);
  });
});
