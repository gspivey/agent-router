/**
 * Tier 1 tests for the fake opencode binary (continuous-mode-papercuts-w4, task 1.2).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 1.6, 1.7, 1.8, design C1
 *
 * The fixture is a real POSIX shell script run as a child process. Short-lived
 * modes run through spawnSync; the long-running group modes run detached so the
 * test can check and end the whole process group. No network, no real opencode.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import { parseOpencodeEvent } from '../../src/adapters/opencode.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../fixtures/fake-opencode.sh');

/** Arguments shaped like `opencode run --format json --model M -- PROMPT`. */
const ARGS_NEW = ['run', '--format', 'json', '--model', 'omlx/test-model', '--', 'hello'];

function fakeEnv(mode: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    FAKE_OPENCODE_MODE: mode,
    ...extra,
  };
}

function runShort(
  mode: string,
  opts: { args?: string[]; env?: Record<string, string>; cwd?: string } = {},
): cp.SpawnSyncReturns<string> {
  return cp.spawnSync(SCRIPT, opts.args ?? ARGS_NEW, {
    env: fakeEnv(mode, opts.env),
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function stdoutLines(result: cp.SpawnSyncReturns<string>): string[] {
  return (result.stdout ?? '').split('\n').filter((l) => l.length > 0);
}

function paramsOf(line: string): Record<string, unknown> {
  const params = parseOpencodeEvent(line).params;
  if (typeof params !== 'object' || params === null) throw new Error('params not an object');
  return Object.fromEntries(Object.entries(params));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else; ESRCH means gone.
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fileHasContent(p: string): boolean {
  try {
    return fs.readFileSync(p, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}

describe('fake-opencode.sh — short-lived modes', () => {
  it('normal prints four events for ses_fake1 and exits 0', () => {
    const r = runShort('normal');
    expect(r.status).toBe(0);
    const params = stdoutLines(r).map(paramsOf);
    expect(params.map((p) => p['type'])).toEqual(['step_start', 'text', 'tool_use', 'step_finish']);
    for (const p of params) expect(p['sessionID']).toBe('ses_fake1');
    expect(params[1]?.['text']).toBe('hello');
    expect(params[2]?.['tool']).toBe('bash');
    expect(params[2]?.['status']).toBe('completed');
    expect(params[3]?.['reason']).toBe('stop');
  });

  it('delay with a zero delay prints the normal events and exits 0', () => {
    const r = runShort('delay', { env: { FAKE_OPENCODE_DELAY_SECONDS: '0' } });
    expect(r.status).toBe(0);
    expect(stdoutLines(r)).toHaveLength(4);
  });

  it('fail prints a step_start without sessionID and exits 3', () => {
    const r = runShort('fail');
    expect(r.status).toBe(3);
    const [first] = stdoutLines(r);
    expect(first).toBeDefined();
    const params = paramsOf(first ?? '');
    expect(params['type']).toBe('step_start');
    expect('sessionID' in params).toBe(false);
  });

  it('fail-after-session prints a step_start with sessionID ses_fake1 and exits 3', () => {
    const r = runShort('fail-after-session');
    expect(r.status).toBe(3);
    const [first] = stdoutLines(r);
    expect(paramsOf(first ?? '')['sessionID']).toBe('ses_fake1');
  });

  it('echo-session echoes the --session value as text and sessionID', () => {
    const r = runShort('echo-session', {
      args: ['run', '--format', 'json', '--model', 'm', '--session', 'abc', '--', 'hi'],
    });
    expect(r.status).toBe(0);
    const [first] = stdoutLines(r);
    const params = paramsOf(first ?? '');
    expect(params['text']).toBe('abc');
    expect(params['sessionID']).toBe('abc');
  });

  it('echo-session falls back to ses_fake1 when no --session is given', () => {
    const r = runShort('echo-session');
    expect(r.status).toBe(0);
    const params = paramsOf(stdoutLines(r)[0] ?? '');
    expect(params['text']).toBe('ses_fake1');
    expect(params['sessionID']).toBe('ses_fake1');
  });

  it('garbage with a zero delay prints one unparseable line first, then the normal events', () => {
    const r = runShort('garbage', { env: { FAKE_OPENCODE_DELAY_SECONDS: '0' } });
    expect(r.status).toBe(0);
    const lines = stdoutLines(r);
    expect(lines.length).toBe(5);
    expect(lines[0]).toBe('not json');
    expect(() => parseOpencodeEvent(lines[0] ?? '')).toThrow(SyntaxError);
    const tail = lines.slice(1).map((l) => paramsOf(l)['type']);
    expect(tail).toEqual(['step_start', 'text', 'tool_use', 'step_finish']);
  });

  it('pwd prints the working directory as the text of one event', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-pwd-'));
    try {
      const r = runShort('pwd', { cwd: dir });
      expect(r.status).toBe(0);
      const params = paramsOf(stdoutLines(r)[0] ?? '');
      expect(params['text']).toBe(fs.realpathSync(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unknown mode exits 2 with a message on stderr', () => {
    const r = runShort('no-such-mode');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown FAKE_OPENCODE_MODE');
  });

  it('writes its numeric pid to FAKE_OPENCODE_PIDFILE before printing events', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-pid-'));
    try {
      const pidfile = path.join(dir, 'pid');
      const r = runShort('normal', { env: { FAKE_OPENCODE_PIDFILE: pidfile } });
      expect(r.status).toBe(0);
      const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      expect(Number.isInteger(pid)).toBe(true);
      expect(pid).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fake-opencode.sh — long-running group modes', () => {
  let tmp: string;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-group-'));
  });

  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** Start a detached fake process and register a group kill for cleanup. */
  function startDetached(mode: string) {
    const pidfile = path.join(tmp, `${mode}.pid`);
    const childPidfile = path.join(tmp, `${mode}.child.pid`);
    const child = cp.spawn(SCRIPT, ARGS_NEW, {
      env: fakeEnv(mode, {
        FAKE_OPENCODE_PIDFILE: pidfile,
        FAKE_OPENCODE_CHILD_PIDFILE: childPidfile,
      }),
      detached: true,
      stdio: 'ignore',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    cleanups.push(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    });
    return { child, exited, pidfile, childPidfile };
  }

  it.each(['hold-group', 'trap-group'])(
    '%s: the script and its background child share one group that SIGKILL ends',
    async (mode) => {
      const { child, exited, pidfile, childPidfile } = startDetached(mode);
      await waitFor(() => fileHasContent(pidfile) && fileHasContent(childPidfile));

      const scriptPid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      const childPid = Number(fs.readFileSync(childPidfile, 'utf8').trim());
      expect(scriptPid).toBe(child.pid);
      expect(isAlive(scriptPid)).toBe(true);
      expect(() => process.kill(-scriptPid, 0)).not.toThrow();
      expect(isAlive(childPid)).toBe(true);

      process.kill(-scriptPid, 'SIGKILL');
      await exited;
      await waitFor(() => !isAlive(childPid));
      expect(isAlive(scriptPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
    },
  );

  it('trap-group: the background child survives SIGTERM to the group', async () => {
    const { exited, pidfile, childPidfile } = startDetached('trap-group');
    await waitFor(() => fileHasContent(pidfile) && fileHasContent(childPidfile));

    const scriptPid = Number(fs.readFileSync(pidfile, 'utf8').trim());
    const childPid = Number(fs.readFileSync(childPidfile, 'utf8').trim());

    process.kill(-scriptPid, 'SIGTERM');
    await exited;
    // Give the signal time to reach the child before checking it.
    await new Promise((r) => setTimeout(r, 200));
    expect(isAlive(childPid)).toBe(true);

    process.kill(-scriptPid, 'SIGKILL');
    await waitFor(() => !isAlive(childPid));
  });
});
