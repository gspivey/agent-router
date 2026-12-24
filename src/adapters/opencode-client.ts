/**
 * Opencode client (continuous-mode-papercuts-w4, items 164–165 / tasks 3.1–4.2).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.1–2.24, design C2.
 *
 * `createOpencodeClient` implements `ACPClient` over one `opencode run --format json`
 * process per prompt. Each process runs detached in `deps.workdir`, so it is its own
 * process group. Its stdout is mapped with `parseOpencodeEvent` and queued for
 * `notifications`. A silent process gets a `heartbeat` notification; a process that exits
 * non-zero or by a signal gets an `opencode_exit` notification. `kill()` and `close()`
 * terminate the process group and end `sessionEnded`; `cancel()` sends SIGTERM to the
 * running group only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';

import type { ACPClient, ACPNotification, McpServerEntry } from '../acp.js';
import type { Logger } from '../log.js';
import { buildOpencodeLaunch } from './opencode-launch.js';
import { parseOpencodeEvent } from './opencode.js';

export const HEARTBEAT_INTERVAL_SECONDS = 30;
export const HEARTBEAT_SOURCE = 'router';
export const KILL_TIMEOUT_SECONDS = 5;
export const KILL_POLL_INTERVAL_MS = 100;
export const SESSION_START_TIMEOUT_SECONDS = 1800;
/** After a prompt process exits, its stdout is read for at most this long. */
export const STDOUT_DRAIN_MS = 200;

const KILLED_BEFORE_SESSION_ID = 'opencode client killed before a sessionID was reported';

export interface OpencodeClientDeps {
  /** Argv prefix placed in front of `opencode`, e.g. `["flock", "gate.lock"]`. */
  gateCommand: string[];
  model: string;
  /** Spawn environment for every prompt process. */
  env: Record<string, string>;
  log: Logger;
  /** The session worktree; every prompt process runs here, never in the daemon's cwd. */
  workdir: string;
  /** Silence before a heartbeat. Default `HEARTBEAT_INTERVAL_SECONDS * 1000`; tests shorten it. */
  heartbeatIntervalMs?: number;
  /** Grace before SIGKILL, and the wait after it. Default `KILL_TIMEOUT_SECONDS * 1000`. */
  killTimeoutMs?: number;
  /** Wait for the first sessionID. Default `SESSION_START_TIMEOUT_SECONDS * 1000`. */
  sessionStartTimeoutMs?: number;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the operating system could not start the process. */
  error?: Error;
}

interface PromptProcess {
  readonly child: ChildProcess;
  /** Settles once the process has exited and its stdout has ended or drained. Never rejects. */
  readonly done: Promise<ProcessResult>;
  /** Set by `cancel()` or `kill()`: this process's prompt then resolves whatever its exit. */
  stopped: boolean;
}

interface StartOptions {
  prompt: string;
  /** Present for a `--session` process; absent for the first process of a session. */
  sessionId?: string;
  /** Called for every sessionID seen on this process's stdout. */
  onSessionId?: (id: string) => void;
}

/** Buffers notifications until the consumer reads them; ends once `end()` is called. */
class NotificationQueue {
  private readonly items: ACPNotification[] = [];
  private waiting: ((result: IteratorResult<ACPNotification>) => void) | undefined;
  private ended = false;

  push(item: ACPNotification): void {
    if (this.ended) return;
    if (this.waiting !== undefined) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ done: false, value: item });
      return;
    }
    this.items.push(item);
  }

  end(): void {
    this.ended = true;
    if (this.waiting !== undefined) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ done: true, value: undefined });
    }
  }

  next(): Promise<IteratorResult<ACPNotification>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ done: false, value: item });
    if (this.ended) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }
}

function sessionIdOf(event: ACPNotification): string | undefined {
  const params: unknown = event.params;
  if (typeof params === 'object' && params !== null && 'sessionID' in params) {
    const id = params.sessionID;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function spawnFailure(error: Error): Error {
  return new Error(`opencode process could not be started: ${error.message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Create an opencode client for one session. The client owns no process until
 * `newSessionWithPrompt` or `sendPrompt` starts one.
 */
export function createOpencodeClient(deps: OpencodeClientDeps): ACPClient {
  const { log } = deps;
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_SECONDS * 1000;
  const killTimeoutMs = deps.killTimeoutMs ?? KILL_TIMEOUT_SECONDS * 1000;
  const sessionStartTimeoutMs = deps.sessionStartTimeoutMs ?? SESSION_START_TIMEOUT_SECONDS * 1000;

  const notes = new NotificationQueue();
  let sessionId: string | undefined;
  let mcpServers: McpServerEntry[] = [];
  let running: PromptProcess | undefined;
  /** Process group id of the most recent child; cleared once a probe finds the group gone. */
  let lastPgid: number | undefined;
  let promptPending = false;
  /** Set by `kill()` and `close()` before any await, so later calls see it at once. */
  let closed = false;

  let resolveEnded: () => void = () => {};
  const sessionEnded = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  void sessionEnded.then(() => notes.end());

  function handleLine(line: string, opts: StartOptions): boolean {
    if (line.trim() === '') return false;
    let event: ACPNotification;
    try {
      event = parseOpencodeEvent(line);
    } catch (error) {
      const message = errorMessage(error);
      log.warn('opencode stdout line not parseable', { error: message });
      notes.push({
        method: 'session/notification',
        params: { type: 'opencode_unparsed', error: message },
      });
      return false;
    }
    notes.push(event);
    const id = sessionIdOf(event);
    if (id !== undefined) {
      if (sessionId === undefined) sessionId = id;
      opts.onSessionId?.(id);
    }
    return true;
  }

  /** True while the group has a member. An `ESRCH` probe clears `lastPgid` (requirement 2.22). */
  function groupAlive(pgid: number): boolean {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ESRCH') {
        if (lastPgid === pgid) lastPgid = undefined;
        return false;
      }
      log.warn('opencode group probe failed', { error: errorMessage(error) });
      return true;
    }
  }

  function signalGroup(pgid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(-pgid, signal);
    } catch (error) {
      if (errorCode(error) !== 'ESRCH') {
        log.warn('opencode group signal failed', { signal, error: errorMessage(error) });
      }
    }
  }

  async function waitForGroupGone(pgid: number, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (groupAlive(pgid)) {
      if (Date.now() >= deadline) return false;
      await sleep(KILL_POLL_INTERVAL_MS);
    }
    return true;
  }

  /**
   * The group-termination helper (design C2). It signals and polls only: it never touches
   * `sessionEnded`, `notifications` or `closed`.
   */
  async function terminateGroup(pgid: number): Promise<void> {
    if (!groupAlive(pgid)) return;
    signalGroup(pgid, 'SIGTERM');
    if (await waitForGroupGone(pgid, killTimeoutMs)) return;
    signalGroup(pgid, 'SIGKILL');
    if (await waitForGroupGone(pgid, killTimeoutMs)) return;
    log.error('opencode process group survived SIGKILL', { pgid });
  }

  function startProcess(opts: StartOptions): PromptProcess {
    const launch = buildOpencodeLaunch({
      gateCommand: deps.gateCommand,
      model: deps.model,
      prompt: opts.prompt,
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      env: deps.env,
      mcpServers,
    });
    const child = spawn(launch.file, launch.args, {
      cwd: deps.workdir,
      env: launch.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    if (pid !== undefined) lastPgid = pid;

    let resolveDone: (result: ProcessResult) => void = () => {};
    const done = new Promise<ProcessResult>((resolve) => {
      resolveDone = resolve;
    });
    const proc: PromptProcess = { child, done, stopped: false };
    running = proc;

    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let stdoutEnded = false;
    let settled = false;
    let heartbeat: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;

    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(heartbeat);
      clearTimeout(drain);
      if (running === proc) running = undefined;
      resolveDone(result);
    };

    // The heartbeat runs while the child runs; it is restarted by each parsed event.
    const armHeartbeat = (): void => {
      clearTimeout(heartbeat);
      if (exit !== undefined || settled) return;
      heartbeat = setTimeout(beat, heartbeatIntervalMs);
    };
    const beat = (): void => {
      notes.push({
        method: 'session/notification',
        params: { type: 'heartbeat', source: HEARTBEAT_SOURCE },
      });
      armHeartbeat();
    };

    const stdout = readline.createInterface({ input: child.stdout });
    stdout.on('line', (line) => {
      if (handleLine(line, opts)) armHeartbeat();
    });
    stdout.on('close', () => {
      stdoutEnded = true;
      if (exit !== undefined) finish({ ...exit });
    });

    const stderr = readline.createInterface({ input: child.stderr });
    stderr.on('line', (line) => log.debug('opencode stderr', { line }));

    child.on('exit', (code, signal) => {
      exit = { code, signal };
      clearTimeout(heartbeat);
      if (code !== 0 || signal !== null) {
        log.warn('opencode process exited non-zero', { code, signal });
        notes.push({
          method: 'session/notification',
          params: { type: 'opencode_exit', code, signal },
        });
      }
      // One probe of the group; `groupAlive` clears `lastPgid` on ESRCH.
      if (pid !== undefined) groupAlive(pid);
      if (stdoutEnded) {
        finish({ code, signal });
      } else {
        drain = setTimeout(() => finish({ code, signal }), STDOUT_DRAIN_MS);
      }
    });
    // Always listen for `error`: without a listener a missing gate binary would crash the daemon.
    child.on('error', (error) => {
      log.warn('opencode process could not be started', { error: error.message });
      notes.push({
        method: 'session/notification',
        params: { type: 'opencode_spawn_failed', error: error.message },
      });
      finish({ code: null, signal: null, error });
    });

    armHeartbeat();
    return proc;
  }

  async function newSessionWithPrompt(
    _cwd: string,
    prompt: string,
    servers: McpServerEntry[] = [],
  ): Promise<string> {
    mcpServers = servers;
    if (lastPgid !== undefined) await terminateGroup(lastPgid);
    if (closed) throw new Error(KILLED_BEFORE_SESSION_ID);
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const proc = startProcess({
        prompt,
        onSessionId: (id) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(id);
        },
      });
      const rejectTimeout = (): void => {
        reject(
          new Error(`opencode reported no sessionID within ${SESSION_START_TIMEOUT_SECONDS} seconds`),
        );
      };
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const pgid = proc.child.pid;
        if (pgid === undefined) {
          rejectTimeout();
          return;
        }
        void terminateGroup(pgid).then(rejectTimeout);
      }, sessionStartTimeoutMs);
      void proc.done.then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result.error !== undefined) {
          reject(spawnFailure(result.error));
        } else if (closed) {
          reject(new Error(KILLED_BEFORE_SESSION_ID));
        } else {
          reject(new Error('opencode process exited before reporting a sessionID'));
        }
      });
    });
  }

  async function sendPrompt(prompt: string): Promise<void> {
    const id = sessionId;
    if (id === undefined) throw new Error('opencode client has no session');
    if (closed) throw new Error('opencode client closed');
    if (promptPending) throw new Error('opencode prompt already running');
    promptPending = true;
    try {
      // Wait for a running process, including the one newSessionWithPrompt started. Its
      // outcome never rejects this call (requirement 2.17); `done` never rejects, so the
      // loop ends as soon as that process finishes.
      while (running !== undefined) {
        await running.done;
      }
      if (closed) throw new Error('opencode client closed');
      // A leftover member of the previous group must not keep the gate's lock (requirement 2.21).
      if (lastPgid !== undefined) await terminateGroup(lastPgid);
      if (closed) throw new Error('opencode client closed');
      const proc = startProcess({ prompt, sessionId: id });
      const result = await proc.done;
      if (result.error !== undefined) throw spawnFailure(result.error);
      if (result.code === 0 || proc.stopped) return;
      throw new Error('opencode process exited unexpectedly');
    } finally {
      promptPending = false;
    }
  }

  function cancel(): void {
    const proc = running;
    if (proc === undefined) return;
    proc.stopped = true;
    if (proc.child.pid !== undefined) signalGroup(proc.child.pid, 'SIGTERM');
  }

  async function kill(): Promise<void> {
    closed = true;
    const proc = running;
    if (proc !== undefined) proc.stopped = true;
    const pgid = proc !== undefined ? proc.child.pid : lastPgid;
    if (pgid !== undefined) await terminateGroup(pgid);
    resolveEnded();
  }

  return {
    async initialize(): Promise<void> {},

    async newSession(): Promise<string> {
      throw new Error('opencode adapter does not support newSession; use newSessionWithPrompt');
    },

    newSessionWithPrompt,

    async loadSession(id: string, servers: McpServerEntry[] = []): Promise<void> {
      sessionId = id;
      mcpServers = servers;
    },

    sendPrompt,

    cancel,

    notifications: {
      [Symbol.asyncIterator]: (): AsyncIterator<ACPNotification> => ({
        next: () => notes.next(),
      }),
    },

    sessionEnded,

    close: kill,

    kill,
  };
}
