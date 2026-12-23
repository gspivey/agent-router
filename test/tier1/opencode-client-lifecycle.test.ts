/**
 * Tier 1 tests for the opencode client lifecycle: heartbeat, cancel, exit and spawn-failure
 * reporting (continuous-mode-papercuts-w4, item 165 / task 4.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.10, 2.12, 2.16, 2.18, 2.19,
 * design C2.
 *
 * Runs against the Fake_Opencode fixture only: no network, no real API tokens, no real opencode.
 * Timers are shortened through `heartbeatIntervalMs`, so no test waits for the 30-second default.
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-lifecycle-'));
  workdir = fs.mkdtempSync(path.join(tmpDir, 'worktree-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface ClientOpts {
  gate?: string;
  heartbeatIntervalMs?: number;
  killTimeoutMs?: number;
  sessionStartTimeoutMs?: number;
  log?: Logger;
}

function clientFor(
  mode: string,
  extraEnv: Record<string, string> = {},
  opts: ClientOpts = {},
): ACPClient {
  return createOpencodeClient({
    gateCommand: [opts.gate ?? SCRIPT],
    model: 'omlx/test-model',
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      FAKE_OPENCODE_MODE: mode,
      ...extraEnv,
    },
    log: opts.log ?? makeLogger(),
    workdir,
    ...(opts.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: opts.heartbeatIntervalMs }
      : {}),
    ...(opts.killTimeoutMs !== undefined ? { killTimeoutMs: opts.killTimeoutMs } : {}),
    ...(opts.sessionStartTimeoutMs !== undefined
      ? { sessionStartTimeoutMs: opts.sessionStartTimeoutMs }
      : {}),
  });
}

/** Start reading notifications in the background; `done` settles when the stream ends. */
function collect(client: ACPClient): { seen: ACPNotification[]; done: Promise<void> } {
  const seen: ACPNotification[] = [];
  const done = (async (): Promise<void> => {
    for await (const n of client.notifications) seen.push(n);
  })();
  return { seen, done };
}

function paramType(n: ACPNotification): unknown {
  const params: unknown = n.params;
  if (typeof params === 'object' && params !== null && 'type' in params) return params.type;
  return undefined;
}

function isHeartbeat(n: ACPNotification): boolean {
  return paramType(n) === 'heartbeat';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    sleep(ms).then(() => false),
  ]);
}

describe('heartbeat', () => {
  it('delay mode emits heartbeats before the first event and none after the process exits', async () => {
    const client = clientFor('delay', { FAKE_OPENCODE_DELAY_SECONDS: '1' }, { heartbeatIntervalMs: 50 });
    const { seen, done } = collect(client);
    await client.newSessionWithPrompt('/ignored', 'hi');
    // The normal events follow the sleep at once and the process then exits; give it time.
    await sleep(300);
    await client.kill();
    await done;

    const firstStep = seen.findIndex((n) => paramType(n) === 'step_start');
    expect(firstStep).toBeGreaterThan(0);
    expect(seen.slice(0, firstStep).filter(isHeartbeat).length).toBeGreaterThan(0);

    const lastFinish = seen.map(paramType).lastIndexOf('step_finish');
    expect(seen.slice(lastFinish + 1).filter(isHeartbeat)).toHaveLength(0);
  });

  it('garbage mode still emits heartbeats, because unparseable lines do not restart the interval', async () => {
    const client = clientFor(
      'garbage',
      { FAKE_OPENCODE_DELAY_SECONDS: '0.3' },
      { heartbeatIntervalMs: 50 },
    );
    const { seen, done } = collect(client);
    await client.newSessionWithPrompt('/ignored', 'hi');
    await client.kill();
    await done;

    const firstStep = seen.findIndex((n) => paramType(n) === 'step_start');
    const beforeFirstEvent = seen.slice(0, firstStep);
    expect(beforeFirstEvent.some((n) => paramType(n) === 'opencode_unparsed')).toBe(true);
    expect(beforeFirstEvent.filter(isHeartbeat).length).toBeGreaterThan(0);
  });
});

describe('cancel', () => {
  it('cancel() in delay mode resolves a running sendPrompt', async () => {
    const client = clientFor('delay', { FAKE_OPENCODE_DELAY_SECONDS: '5' });
    await client.loadSession('ses_fake1');
    const prompt = client.sendPrompt('work');
    await sleep(100);
    client.cancel();
    await expect(prompt).resolves.toBeUndefined();
    await client.kill();
  });

  it('cancel() while newSessionWithPrompt waits for a sessionID rejects it with the exited message', async () => {
    const client = clientFor('delay', { FAKE_OPENCODE_DELAY_SECONDS: '5' });
    const start = client.newSessionWithPrompt('/ignored', 'first');
    await sleep(100);
    client.cancel();
    await expect(start).rejects.toThrow('opencode process exited before reporting a sessionID');
    await client.kill();
  });

  it('cancel() with no process running does nothing and does not throw', async () => {
    const client = clientFor('normal');
    expect(() => client.cancel()).not.toThrow();
    await client.kill();
  });
});

describe('exit reporting', () => {
  it('a non-zero exit after the session is reported as opencode_exit with a warning', async () => {
    const log = makeLogger();
    const client = clientFor('fail-after-session', {}, { log });
    const { seen, done } = collect(client);
    await client.newSessionWithPrompt('/ignored', 'first');
    await sleep(300);

    expect(seen).toContainEqual({
      method: 'session/notification',
      params: { type: 'opencode_exit', code: 3, signal: null },
    });
    expect(log.warn).toHaveBeenCalledWith('opencode process exited non-zero', {
      code: 3,
      signal: null,
    });
    expect(await settlesWithin(client.sessionEnded, 100)).toBe(false);

    await client.kill();
    await done;
  });

  it('a process ended from outside by SIGKILL rejects the pending sendPrompt and reports opencode_exit', async () => {
    const pidFile = path.join(tmpDir, 'leader.pid');
    const client = clientFor('delay', {
      FAKE_OPENCODE_DELAY_SECONDS: '5',
      FAKE_OPENCODE_PIDFILE: pidFile,
    });
    const { seen, done } = collect(client);
    await client.loadSession('ses_fake1');
    const prompt = client.sendPrompt('work');
    const pid = Number(await waitForFile(pidFile));
    process.kill(pid, 'SIGKILL');

    await expect(prompt).rejects.toThrow('opencode process exited unexpectedly');
    expect(seen).toContainEqual({
      method: 'session/notification',
      params: { type: 'opencode_exit', code: null, signal: 'SIGKILL' },
    });
    await client.kill();
    await done;
  });
});

describe('spawn failure', () => {
  it('a missing gate binary rejects newSessionWithPrompt, emits opencode_spawn_failed and does not crash', async () => {
    const client = clientFor('normal', {}, { gate: '/nonexistent/gate' });
    const { seen, done } = collect(client);
    await expect(client.newSessionWithPrompt('/ignored', 'first')).rejects.toThrow(
      'opencode process could not be started: spawn /nonexistent/gate ENOENT',
    );
    await client.kill();
    await done;
    expect(seen.some((n) => paramType(n) === 'opencode_spawn_failed')).toBe(true);
  });
});

async function waitForFile(file: string, ms = 3000): Promise<string> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text !== '') return text;
    }
    await sleep(20);
  }
  throw new Error(`file not written: ${file}`);
}
