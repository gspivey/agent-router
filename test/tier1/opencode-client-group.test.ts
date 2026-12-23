/**
 * Tier 1 tests for opencode process-group termination, `lastPgid`, the start timeout and
 * kill-while-pending (continuous-mode-papercuts-w4, item 165 / task 4.2).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.13, 2.16, 2.20–2.24,
 * design C2.
 *
 * Runs against the Fake_Opencode fixture only: no network, no real API tokens, no real opencode.
 * `killTimeoutMs` is 200 so the SIGKILL step is reached quickly in `trap-group` mode.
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-group-'));
  workdir = fs.mkdtempSync(path.join(tmpDir, 'worktree-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The env object is read on every spawn, so a test may change the mode between prompts. */
function envFor(mode: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    FAKE_OPENCODE_MODE: mode,
    FAKE_OPENCODE_CHILD_PIDFILE: path.join(tmpDir, 'child.pid'),
    FAKE_OPENCODE_PIDFILE: path.join(tmpDir, 'leader.pid'),
    ...extra,
  };
}

function clientFor(
  env: Record<string, string>,
  opts: { gate?: string; sessionStartTimeoutMs?: number } = {},
): ACPClient {
  return createOpencodeClient({
    gateCommand: [opts.gate ?? SCRIPT],
    model: 'omlx/test-model',
    env,
    log: makeLogger(),
    workdir,
    killTimeoutMs: 200,
    ...(opts.sessionStartTimeoutMs !== undefined
      ? { sessionStartTimeoutMs: opts.sessionStartTimeoutMs }
      : {}),
  });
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

async function waitForFile(file: string, ms = 3000): Promise<number> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text !== '') return Number(text);
    }
    await sleep(20);
  }
  throw new Error(`file not written: ${file}`);
}

/** True when no process with this pid exists (kill with signal 0 throws ESRCH). */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
  }
}

function paramType(n: ACPNotification): unknown {
  const params: unknown = n.params;
  if (typeof params === 'object' && params !== null && 'type' in params) return params.type;
  return undefined;
}

describe('kill() terminates the process group', () => {
  it('hold-group: kill() ends the script and the background child', async () => {
    const env = envFor('hold-group');
    const client = clientFor(env);
    await client.newSessionWithPrompt('/ignored', 'first');
    const childPid = await waitForFile(env['FAKE_OPENCODE_CHILD_PIDFILE']!);

    await client.kill();
    expect(isGone(childPid)).toBe(true);
  });

  it('trap-group: kill() resolves only after the SIGTERM-ignoring child is gone', async () => {
    const env = envFor('trap-group');
    const client = clientFor(env);
    await client.newSessionWithPrompt('/ignored', 'first');
    const childPid = await waitForFile(env['FAKE_OPENCODE_CHILD_PIDFILE']!);

    expect(await settlesWithin(client.kill(), 5000)).toBe(true);
    expect(isGone(childPid)).toBe(true);
  });

  it('kill() resolves a running sendPrompt when it ends the process', async () => {
    const env = envFor('hold-group');
    const client = clientFor(env);
    await client.loadSession('ses_fake1');
    const prompt = client.sendPrompt('work');
    await waitForFile(env['FAKE_OPENCODE_CHILD_PIDFILE']!);

    await client.kill();
    await expect(prompt).resolves.toBeUndefined();
  });

  it('a sendPrompt called after kill() rejects with opencode client closed', async () => {
    const client = clientFor(envFor('normal'));
    await client.loadSession('ses_fake1');
    await client.kill();
    await expect(client.sendPrompt('late')).rejects.toThrow('opencode client closed');
  });

  it('kill() sets closed before the first SIGTERM is sent', async () => {
    const client = clientFor(envFor('hold-group'));
    await client.loadSession('ses_fake1');
    const running = client.sendPrompt('work');
    await sleep(100);

    const original = process.kill.bind(process);
    let rejectionSeenInSignal: string | undefined;
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 'SIGTERM' && rejectionSeenInSignal === undefined) {
        client.sendPrompt('during kill').catch((error: unknown) => {
          rejectionSeenInSignal = error instanceof Error ? error.message : String(error);
        });
      }
      return original(pid, signal);
    });
    await client.kill();
    spy.mockRestore();

    await expect(running).resolves.toBeUndefined();
    expect(rejectionSeenInSignal).toBe('opencode client closed');
  });

  it('after a normal run, kill() resolves at once and sends no SIGTERM or SIGKILL', async () => {
    const client = clientFor(envFor('normal'));
    await client.newSessionWithPrompt('/ignored', 'first');
    await sleep(300);

    const spy = vi.spyOn(process, 'kill');
    expect(await settlesWithin(client.kill(), 1000)).toBe(true);
    const termination = spy.mock.calls.filter(
      ([, signal]) => signal === 'SIGTERM' || signal === 'SIGKILL',
    );
    spy.mockRestore();
    expect(termination).toEqual([]);
  });
});

describe('leftover group and the start timeout', () => {
  it('hold-group: after the leader is SIGKILLed, the pending sendPrompt rejects promptly and kill() still ends the background child', async () => {
    const env = envFor('hold-group');
    const client = clientFor(env);
    await client.loadSession('ses_fake1');
    const prompt = client.sendPrompt('work');
    const leaderPid = await waitForFile(env['FAKE_OPENCODE_PIDFILE']!);
    const childPid = await waitForFile(env['FAKE_OPENCODE_CHILD_PIDFILE']!);

    process.kill(leaderPid, 'SIGKILL');
    // The backgrounded sleep keeps stdout open, so only the exit event plus STDOUT_DRAIN_MS
    // can end this prompt; a close-based wait would take the sleep's full 60 seconds.
    const outcome = await Promise.race([
      prompt.then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
      sleep(1000).then(() => 'timeout'),
    ]);
    expect(outcome).toBe('opencode process exited unexpectedly');

    await client.kill();
    expect(isGone(childPid)).toBe(true);
  });

  it('a leftover group is terminated before the next spawn, and sessionEnded and notifications stay live', async () => {
    const env = envFor('hold-group');
    const client = clientFor(env);
    await client.loadSession('ses_fake1');
    const first = client.sendPrompt('work');
    const leaderPid = await waitForFile(env['FAKE_OPENCODE_PIDFILE']!);
    const childPid = await waitForFile(env['FAKE_OPENCODE_CHILD_PIDFILE']!);
    process.kill(leaderPid, 'SIGKILL');
    await expect(first).rejects.toThrow('opencode process exited unexpectedly');

    // The next prompt runs the normal mode; its spawn must first end the leftover sleep.
    env['FAKE_OPENCODE_MODE'] = 'normal';
    const notes: ACPNotification[] = [];
    const reader = (async (): Promise<void> => {
      for await (const n of client.notifications) notes.push(n);
    })();
    await client.sendPrompt('again');
    expect(isGone(childPid)).toBe(true);
    expect(await settlesWithin(client.sessionEnded, 100)).toBe(false);
    expect(notes.some((n) => paramType(n) === 'step_finish')).toBe(true);

    await client.kill();
    await reader;
  });

  it('a start timeout terminates the group, rejects with the fixed message and leaves sessionEnded pending', async () => {
    const env = envFor('delay', { FAKE_OPENCODE_DELAY_SECONDS: '2' });
    const client = clientFor(env, { sessionStartTimeoutMs: 200 });
    const start = client.newSessionWithPrompt('/ignored', 'first');
    await expect(start).rejects.toThrow('opencode reported no sessionID within 1800 seconds');

    const pid = await waitForFile(env['FAKE_OPENCODE_PIDFILE']!);
    expect(isGone(pid)).toBe(true);
    expect(await settlesWithin(client.sessionEnded, 100)).toBe(false);
    await client.kill();
  });

  it('kill() while newSessionWithPrompt is pending rejects it with the killed message', async () => {
    const client = clientFor(envFor('delay', { FAKE_OPENCODE_DELAY_SECONDS: '5' }));
    const start = client.newSessionWithPrompt('/ignored', 'first');
    // Attach the assertion before kill() so the rejection is never unhandled.
    const rejected = expect(start).rejects.toThrow(
      'opencode client killed before a sessionID was reported',
    );
    await sleep(100);
    await client.kill();
    await rejected;
  });

  it('a sendPrompt queued behind a running process is rejected by kill() and spawns no second process', async () => {
    const argsLog = path.join(tmpDir, 'argv.log');
    const gate = path.join(tmpDir, 'recording-gate.sh');
    fs.writeFileSync(
      gate,
      ['#!/bin/sh', `printf '%s\\n' "$*" >> '${argsLog}'`, `exec '${SCRIPT}' "$@"`, ''].join('\n'),
      { mode: 0o755 },
    );
    // trap-group: the leader exits on SIGTERM while the child survives, so the helper is
    // still polling when the queued prompt wakes.
    const client = clientFor(envFor('trap-group'), { gate });
    await client.newSessionWithPrompt('/ignored', 'first');
    await waitForFile(path.join(tmpDir, 'child.pid'));
    const queued = client.sendPrompt('queued');
    const rejected = expect(queued).rejects.toThrow('opencode client closed');
    await sleep(50);

    await client.kill();
    await rejected;
    const argv = fs.readFileSync(argsLog, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(argv).toHaveLength(1);
  });
});
