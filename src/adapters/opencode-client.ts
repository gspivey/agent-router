/**
 * Opencode client core (continuous-mode-papercuts-w4, item 164 / tasks 3.1 and 3.2).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.1–2.9, 2.11, 2.14–2.17,
 * design C2.
 *
 * `createOpencodeClient` implements `ACPClient` over one `opencode run --format json`
 * process per prompt. Each process runs detached in `deps.workdir`. Its stdout is mapped
 * with `parseOpencodeEvent` and queued for `notifications`.
 *
 * Not in this module yet (task 4.x): the heartbeat, `cancel()` as a signal, the
 * `opencode_exit` notification, group escalation (`terminateGroup`), the start timeout,
 * the `STDOUT_DRAIN_MS` bound and the `closed` rejections of requirement 2.24. `cancel()`
 * is a no-op until task 4.1.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';

import type { ACPClient, ACPNotification, McpServerEntry } from '../acp.js';
import type { Logger } from '../log.js';
import { buildOpencodeLaunch } from './opencode-launch.js';
import { parseOpencodeEvent } from './opencode.js';

export interface OpencodeClientDeps {
  /** Argv prefix placed in front of `opencode`, e.g. `["flock", "gate.lock"]`. */
  gateCommand: string[];
  model: string;
  /** Spawn environment for every prompt process. */
  env: Record<string, string>;
  log: Logger;
  /** The session worktree; every prompt process runs here, never in the daemon's cwd. */
  workdir: string;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the operating system could not start the process. */
  error?: Error;
}

interface PromptProcess {
  readonly child: ChildProcess;
  /** Settles once the process has exited and its stdout has ended. Never rejects. */
  readonly done: Promise<ProcessResult>;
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

/**
 * Create an opencode client for one session. The client owns no process until
 * `newSessionWithPrompt` or `sendPrompt` starts one.
 */
export function createOpencodeClient(deps: OpencodeClientDeps): ACPClient {
  const { log } = deps;
  const notes = new NotificationQueue();
  let sessionId: string | undefined;
  let mcpServers: McpServerEntry[] = [];
  let running: PromptProcess | undefined;
  let promptPending = false;
  let killRequested = false;
  let closed = false;

  let resolveEnded: () => void = () => {};
  const sessionEnded = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  void sessionEnded.then(() => notes.end());

  function handleLine(line: string, opts: StartOptions): void {
    if (line.trim() === '') return;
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
      return;
    }
    notes.push(event);
    const id = sessionIdOf(event);
    if (id !== undefined) {
      if (sessionId === undefined) sessionId = id;
      opts.onSessionId?.(id);
    }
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

    let resolveDone: (result: ProcessResult) => void = () => {};
    const done = new Promise<ProcessResult>((resolve) => {
      resolveDone = resolve;
    });
    const proc: PromptProcess = { child, done };
    running = proc;

    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let stdoutEnded = false;
    let settled = false;
    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      if (running === proc) running = undefined;
      resolveDone(result);
    };

    const stdout = readline.createInterface({ input: child.stdout });
    stdout.on('line', (line) => handleLine(line, opts));
    stdout.on('close', () => {
      stdoutEnded = true;
      if (exit !== undefined) finish({ ...exit });
    });

    const stderr = readline.createInterface({ input: child.stderr });
    stderr.on('line', (line) => log.debug('opencode stderr', { line }));

    child.on('exit', (code, signal) => {
      exit = { code, signal };
      if (stdoutEnded) finish({ code, signal });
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

    return proc;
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

  async function newSessionWithPrompt(
    _cwd: string,
    prompt: string,
    servers: McpServerEntry[] = [],
  ): Promise<string> {
    mcpServers = servers;
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const proc = startProcess({
        prompt,
        onSessionId: (id) => {
          if (settled) return;
          settled = true;
          resolve(id);
        },
      });
      void proc.done.then((result) => {
        if (settled) return;
        settled = true;
        reject(
          result.error !== undefined
            ? spawnFailure(result.error)
            : new Error('opencode process exited before reporting a sessionID'),
        );
      });
    });
  }

  async function sendPrompt(prompt: string): Promise<void> {
    const id = sessionId;
    if (id === undefined) throw new Error('opencode client has no session');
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
      const result = await startProcess({ prompt, sessionId: id }).done;
      if (result.error !== undefined) throw spawnFailure(result.error);
      if (result.code === 0 || killRequested) return;
      throw new Error('opencode process exited unexpectedly');
    } finally {
      promptPending = false;
    }
  }

  async function kill(): Promise<void> {
    killRequested = true;
    closed = true;
    const proc = running;
    if (proc !== undefined && proc.child.pid !== undefined) {
      signalGroup(proc.child.pid, 'SIGTERM');
      await proc.done;
    }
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

    // Task 4.1 sends SIGTERM to the running group here; until then a cancel does nothing.
    cancel(): void {},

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
