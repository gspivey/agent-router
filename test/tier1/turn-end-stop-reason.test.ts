/**
 * Tier 1 tests for the optional `onTurnEnd` ACP client hook (task 1.1, C1).
 *
 * Covers:
 *  - newSessionWithPrompt reports the first turn's stopReason through onTurnEnd
 *  - sendPrompt reports the stopReason of its turn through onTurnEnd
 *  - onTurnEnd is optional on the ACPClient interface (fakes need not implement it)
 *
 * Requirements: 1.1
 */
import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { createACPClientFromStreams } from '../../src/acp.js';
import type { ACPClient } from '../../src/acp.js';

function makeClient() {
  const fakeStdout = new PassThrough();
  const fakeStdin = new PassThrough();
  fakeStdin.resume();
  const sessionEnded = new Promise<void>(() => {});
  const client = createACPClientFromStreams(fakeStdin, fakeStdout, sessionEnded);
  function send(obj: unknown) {
    fakeStdout.write(JSON.stringify(obj) + '\n');
  }
  /** Let queued stream data and promise continuations run. */
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { client, send, flush };
}

describe('onTurnEnd — newSessionWithPrompt (task 1.1)', () => {
  it('testNewSessionWithPromptReportsStopReason', async () => {
    const { client, send, flush } = makeClient();
    const seen: Array<string | undefined> = [];
    client.onTurnEnd?.((stopReason) => seen.push(stopReason));

    // session/new is request id 1; the first session/prompt is id 2.
    const created = client.newSessionWithPrompt('/tmp', 'hello');
    send({ jsonrpc: '2.0', id: 1, result: { sessionId: 's1' } });
    await created;
    await flush();
    expect(seen).toEqual([]); // turn has not ended yet

    send({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
    await flush();
    expect(seen).toEqual(['end_turn']);
  });
});

describe('onTurnEnd — sendPrompt (task 1.1)', () => {
  it('testSendPromptReportsStopReason', async () => {
    const { client, send, flush } = makeClient();
    const seen: Array<string | undefined> = [];
    client.onTurnEnd?.((stopReason) => seen.push(stopReason));

    const created = client.newSession('/tmp');
    send({ jsonrpc: '2.0', id: 1, result: { sessionId: 's1' } });
    await created;

    const first = client.sendPrompt('one');
    send({ jsonrpc: '2.0', id: 2, result: { stopReason: 'max_tokens' } });
    await first;
    await flush();
    expect(seen).toEqual(['max_tokens']);

    // A response without a stopReason is reported as undefined.
    const second = client.sendPrompt('two');
    send({ jsonrpc: '2.0', id: 3, result: {} });
    await second;
    await flush();
    expect(seen).toEqual(['max_tokens', undefined]);
  });

  it('testSendPromptErrorDoesNotReportTurnEnd', async () => {
    const { client, send, flush } = makeClient();
    const seen: Array<string | undefined> = [];
    client.onTurnEnd?.((stopReason) => seen.push(stopReason));

    const created = client.newSession('/tmp');
    send({ jsonrpc: '2.0', id: 1, result: { sessionId: 's1' } });
    await created;

    const failed = client.sendPrompt('boom');
    send({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'nope' } });
    await expect(failed).rejects.toThrow('nope');
    await flush();
    expect(seen).toEqual([]);
  });
});

describe('onTurnEnd — optional member (task 1.1)', () => {
  it('testOnTurnEndIsOptionalOnFakes', () => {
    // Compiles only if onTurnEnd is optional on ACPClient.
    const fake: ACPClient = {
      initialize: async () => {},
      newSession: async () => 's',
      newSessionWithPrompt: async () => 's',
      loadSession: async () => {},
      sendPrompt: async () => {},
      cancel: () => {},
      notifications: (async function* () {})(),
      sessionEnded: new Promise<void>(() => {}),
      close: async () => {},
      kill: async () => {},
    };
    expect(fake.onTurnEnd).toBeUndefined();
  });

  it('testEveryRegisteredHandlerIsCalled', async () => {
    const { client, send, flush } = makeClient();
    const a: Array<string | undefined> = [];
    const b: Array<string | undefined> = [];
    client.onTurnEnd?.((s) => a.push(s));
    client.onTurnEnd?.((s) => b.push(s));

    const created = client.newSession('/tmp');
    send({ jsonrpc: '2.0', id: 1, result: { sessionId: 's1' } });
    await created;
    const p = client.sendPrompt('x');
    send({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
    await p;
    await flush();
    expect(a).toEqual(['end_turn']);
    expect(b).toEqual(['end_turn']);
  });
});
