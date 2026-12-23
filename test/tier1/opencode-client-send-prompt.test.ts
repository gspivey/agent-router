/**
 * Tier 1 tests for `sendPrompt` on the opencode client (continuous-mode-papercuts-w4,
 * item 164 / task 3.2).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.7, 2.8, 2.9, 2.16, 2.17,
 * design C2.
 *
 * Runs against the Fake_Opencode fixture only: no network, no real API tokens, no real opencode.
 * The waiting-behind-a-running-process test also uses a small argv-recording wrapper written
 * into a temp directory, so it can assert that the waiting prompt spawns `--session <id>`.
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-send-prompt-'));
  workdir = fs.mkdtempSync(path.join(tmpDir, 'worktree-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function envFor(mode: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    FAKE_OPENCODE_MODE: mode,
    ...extra,
  };
}

function clientFor(
  mode: string,
  opts: { gate?: string; extraEnv?: Record<string, string> } = {},
): ACPClient {
  return createOpencodeClient({
    gateCommand: [opts.gate ?? SCRIPT],
    model: 'omlx/test-model',
    env: envFor(mode, opts.extraEnv),
    log: makeLogger(),
    workdir,
  });
}

/** A gate command that appends each argv to `argsLog`, then runs the fixture. */
function recordingGate(argsLog: string): string {
  const gate = path.join(tmpDir, 'recording-gate.sh');
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${argsLog}'`,
    `exec '${SCRIPT}' "$@"`,
    '',
  ].join('\n');
  fs.writeFileSync(gate, script, { mode: 0o755 });
  return gate;
}

function paramType(n: ACPNotification): unknown {
  const params: unknown = n.params;
  if (typeof params === 'object' && params !== null && 'type' in params) return params.type;
  return undefined;
}

function paramText(n: ACPNotification): unknown {
  const params: unknown = n.params;
  if (typeof params === 'object' && params !== null && 'text' in params) return params.text;
  return undefined;
}

/** Drain every notification the client has queued, then end the stream with kill(). */
async function drainAfterKill(client: ACPClient): Promise<ACPNotification[]> {
  await client.kill();
  const seen: ACPNotification[] = [];
  for await (const n of client.notifications) seen.push(n);
  return seen;
}

describe('sendPrompt with a stored session id', () => {
  it('loadSession then sendPrompt spawns with --session <id> (echo-session echoes it)', async () => {
    const client = clientFor('echo-session');
    await client.loadSession('abc');
    await client.sendPrompt('hello');

    const seen = await drainAfterKill(client);
    const echoed = seen.find((n) => paramType(n) === 'text');
    expect(echoed && paramText(echoed)).toBe('abc');
  });

  it('a sendPrompt called while the first process runs waits for it, then spawns with --session ses_fake1', async () => {
    const argsLog = path.join(tmpDir, 'argv.log');
    const client = clientFor('delay', {
      gate: recordingGate(argsLog),
      extraEnv: { FAKE_OPENCODE_DELAY_SECONDS: '0.2' },
    });

    await client.newSessionWithPrompt('/ignored', 'first');
    // The first process still holds the client's running slot here: its exit event has not
    // been handled yet, so this call must wait rather than spawn at once.
    await client.sendPrompt('second');

    const argv = fs.readFileSync(argsLog, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(argv).toHaveLength(2);
    expect(argv[0]).not.toContain('--session');
    expect(argv[1]).toContain('--session ses_fake1');

    const seen = await drainAfterKill(client);
    expect(seen.filter((n) => paramType(n) === 'step_start')).toHaveLength(2);
  });

  it('a second sendPrompt while one is waiting rejects with prompt already running', async () => {
    const client = clientFor('delay', { extraEnv: { FAKE_OPENCODE_DELAY_SECONDS: '0.2' } });
    await client.newSessionWithPrompt('/ignored', 'first');

    const waiting = client.sendPrompt('second');
    await expect(client.sendPrompt('third')).rejects.toThrow('opencode prompt already running');
    await expect(waiting).resolves.toBeUndefined();
    await client.kill();
  });

  it('rejects with unexpectedly-exited when the sendPrompt process exits non-zero', async () => {
    const client = clientFor('fail');
    await client.loadSession('abc');
    await expect(client.sendPrompt('hello')).rejects.toThrow('opencode process exited unexpectedly');
    await client.kill();
  });

  it('is not rejected by the first process failing, and rejects only after its own process exits', async () => {
    // fail-after-session: the first process reports ses_fake1 then exits 3. The sendPrompt
    // must wait for that exit, then run its own process, which also exits 3.
    const client = clientFor('fail-after-session');
    await client.newSessionWithPrompt('/ignored', 'first');

    await expect(client.sendPrompt('second')).rejects.toThrow('opencode process exited unexpectedly');

    // Two step_start events prove the sendPrompt's own process ran before its rejection.
    const seen = await drainAfterKill(client);
    expect(seen.filter((n) => paramType(n) === 'step_start')).toHaveLength(2);
  });
});

describe('sendPrompt without a session', () => {
  it('rejects with no session when no session id is stored', async () => {
    const client = clientFor('normal');
    await expect(client.sendPrompt('hello')).rejects.toThrow('opencode client has no session');
    await client.kill();
  });
});
