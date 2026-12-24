/**
 * Tier 1 tests for the opencode client core, session setup and notifications
 * (continuous-mode-papercuts-w4, item 164 / task 3.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.1, 2.4–2.6, 2.11, 2.14–2.16,
 * design C2.
 *
 * Runs against the Fake_Opencode fixture only: no network, no real API tokens, no real opencode.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import type { ACPClient, ACPNotification } from '../../src/acp.js';
import type { Logger } from '../../src/log.js';
import { createOpencodeClient } from '../../src/adapters/opencode-client.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../fixtures/fake-opencode.sh');

function makeLogger(): Logger {
  const log: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  };
  return log;
}

let tmpDir: string;
let workdir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-client-'));
  workdir = fs.mkdtempSync(path.join(tmpDir, 'worktree-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function clientFor(mode: string, extraEnv: Record<string, string> = {}, log = makeLogger()): ACPClient {
  return createOpencodeClient({
    gateCommand: [SCRIPT],
    model: 'omlx/test-model',
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      FAKE_OPENCODE_MODE: mode,
      ...extraEnv,
    },
    log,
    workdir,
  });
}

/** Read notifications until `stop` matches one (inclusive) or the stream ends. */
async function readUntil(
  client: ACPClient,
  stop: (n: ACPNotification) => boolean,
): Promise<ACPNotification[]> {
  const seen: ACPNotification[] = [];
  for await (const n of client.notifications) {
    seen.push(n);
    if (stop(n)) break;
  }
  return seen;
}

function paramType(n: ACPNotification): unknown {
  const params: unknown = n.params;
  if (typeof params === 'object' && params !== null && 'type' in params) return params.type;
  return undefined;
}

function isFinalEvent(n: ACPNotification): boolean {
  return paramType(n) === 'step_finish';
}

async function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  const pending = Symbol('pending');
  const result = await Promise.race([
    promise.then(() => 'settled' as const),
    new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), ms)),
  ]);
  return result !== pending;
}

describe('createOpencodeClient session setup', () => {
  it('newSessionWithPrompt resolves with the sessionID and the stream carries the four mapped events', async () => {
    const client = clientFor('normal');
    const id = await client.newSessionWithPrompt('/ignored', 'hello');
    expect(id).toBe('ses_fake1');

    const seen = await readUntil(client, isFinalEvent);
    expect(seen.map(paramType)).toEqual(['step_start', 'text', 'tool_use', 'step_finish']);
    expect(seen[1]?.params).toMatchObject({ type: 'text', text: 'hello', sessionID: 'ses_fake1' });
    await client.kill();
  });

  it('runs the process in deps.workdir whatever cwd newSessionWithPrompt was given', async () => {
    const client = clientFor('pwd');
    await client.newSessionWithPrompt(process.cwd(), 'hello');

    // pwd mode prints one text event and no step_finish, so stop on the text event.
    const seen = await readUntil(client, (n) => paramType(n) === 'text');
    const text = seen.find((n) => paramType(n) === 'text');
    const params = text?.params as { text?: unknown } | undefined;
    expect(typeof params?.text).toBe('string');
    expect(fs.realpathSync(String(params?.text))).toBe(fs.realpathSync(workdir));
    expect(fs.realpathSync(workdir)).not.toBe(fs.realpathSync(process.cwd()));
    await client.kill();
  });

  it('rejects with the no-sessionID message when the first process exits before reporting one', async () => {
    const client = clientFor('fail');
    await expect(client.newSessionWithPrompt('/ignored', 'hello')).rejects.toThrow(
      'opencode process exited before reporting a sessionID',
    );
    await client.kill();
  });

  it('resolves ses_fake1 when the first process reports the sessionID and then exits non-zero', async () => {
    const client = clientFor('fail-after-session');
    await expect(client.newSessionWithPrompt('/ignored', 'hello')).resolves.toBe('ses_fake1');
    await client.kill();
  });

  it('rejects an unstarted process when the gate binary is missing', async () => {
    const client = createOpencodeClient({
      gateCommand: [path.join(tmpDir, 'no-such-gate')],
      model: 'omlx/test-model',
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      log: makeLogger(),
      workdir,
    });
    await expect(client.newSessionWithPrompt('/ignored', 'hello')).rejects.toThrow(
      /^opencode process could not be started: /,
    );
    await client.kill();
  });
});

describe('createOpencodeClient loadSession and newSession', () => {
  it('loadSession stores the id and spawns no process', async () => {
    // `fail` would emit a step_start if a process were spawned; the stream must stay empty.
    const client = clientFor('fail');
    await client.loadSession('abc');
    await client.kill();
    const seen = await readUntil(client, () => false);
    expect(seen).toEqual([]);
  });

  it('newSession rejects with its message', async () => {
    const client = clientFor('normal');
    await expect(client.newSession('/ignored')).rejects.toThrow(
      'opencode adapter does not support newSession; use newSessionWithPrompt',
    );
    await client.kill();
  });
});

describe('createOpencodeClient notifications and session end', () => {
  it('garbage mode yields opencode_unparsed notifications and then the normal events', async () => {
    const log = makeLogger();
    const client = clientFor('garbage', { FAKE_OPENCODE_DELAY_SECONDS: '0.1' }, log);
    await client.newSessionWithPrompt('/ignored', 'hello');

    const seen = await readUntil(client, isFinalEvent);
    const types = seen.map(paramType);
    expect(types).toContain('opencode_unparsed');
    expect(types.indexOf('opencode_unparsed')).toBeLessThan(types.indexOf('step_finish'));
    expect(types.slice(-4)).toEqual(['step_start', 'text', 'tool_use', 'step_finish']);
    expect(log.warn).toHaveBeenCalledWith('opencode stdout line not parseable', expect.anything());
    await client.kill();
  });

  it('sessionEnded stays pending after a prompt finishes and resolves after kill()', async () => {
    const client = clientFor('normal');
    await client.newSessionWithPrompt('/ignored', 'hello');
    await readUntil(client, isFinalEvent);

    expect(await settlesWithin(client.sessionEnded, 100)).toBe(false);
    await client.kill();
    expect(await settlesWithin(client.sessionEnded, 1000)).toBe(true);
  });

  it('kill() with no child resolves at once and ends the notification stream', async () => {
    const client = clientFor('normal');
    expect(await settlesWithin(client.kill(), 1000)).toBe(true);
    expect(await settlesWithin(client.sessionEnded, 1000)).toBe(true);
    const seen = await readUntil(client, () => false);
    expect(seen).toEqual([]);
  });

  it('kill() terminates the running process group and resolves once it has exited', async () => {
    const pidFile = path.join(tmpDir, 'child.pid');
    const client = clientFor('hold-group', { FAKE_OPENCODE_CHILD_PIDFILE: pidFile });
    await client.newSessionWithPrompt('/ignored', 'hello');
    expect(fs.existsSync(pidFile)).toBe(true);

    expect(await settlesWithin(client.kill(), 5000)).toBe(true);
    expect(await settlesWithin(client.sessionEnded, 1000)).toBe(true);
  });

  it('close() behaves like kill()', async () => {
    const client = clientFor('normal');
    await client.newSessionWithPrompt('/ignored', 'hello');
    expect(await settlesWithin(client.close(), 5000)).toBe(true);
    expect(await settlesWithin(client.sessionEnded, 1000)).toBe(true);
  });
});
