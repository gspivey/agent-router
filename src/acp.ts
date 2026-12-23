import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ChildProcess } from 'node:child_process';
import type { StreamEntry } from './session-files.js';

export interface ACPNotification {
  method: string;
  params: unknown;
}

/**
 * One entry of the ACP `session/new` (and `session/load`) `mcpServers` array.
 *
 * This is the Agent Client Protocol stdio server shape, distinct from the kiro
 * `mcp.json` object format used by `scripts/install-mcp-config.sh`. Crucially,
 * `env` is an ARRAY of `{ name, value }` pairs — NOT a `Record`.
 *
 * See https://agentclientprotocol.com/protocol/session-setup
 */
export interface McpServerEntry {
  /** Human-recognizable server name, e.g. "agent-router". */
  name: string;
  /** Executable to spawn (stdio transport). */
  command: string;
  /** Arguments passed to `command`. */
  args: string[];
  /** Environment variables as an ARRAY of name/value pairs (NOT a Record). */
  env: Array<{ name: string; value: string }>;
}

export interface ACPClient {
  initialize(): Promise<void>;
  newSession(cwd: string, mcpServers?: McpServerEntry[]): Promise<string>;
  newSessionWithPrompt(cwd: string, prompt: string, mcpServers?: McpServerEntry[]): Promise<string>;
  loadSession(sessionId: string, mcpServers?: McpServerEntry[]): Promise<void>;
  sendPrompt(prompt: string): Promise<void>;
  cancel(): void;
  readonly notifications: AsyncIterable<ACPNotification>;
  readonly sessionEnded: Promise<void>;
  close(): Promise<void>;
  kill(): Promise<void>;
  /**
   * Optional: register a handler called each time a `session/prompt` response
   * arrives (a turn ended), with the response `stopReason` (`undefined` when
   * absent). Handlers must not throw; they run inside the stdout reader.
   */
  onTurnEnd?(handler: (stopReason: string | undefined) => void): void;
}

/** JSON-RPC 2.0 request (client → agent) */
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

/** JSON-RPC 2.0 response (agent → client) */
interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** JSON-RPC 2.0 notification (agent → client, no id) */
interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcRequest | JsonRpcNotification;

function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg);
}

/**
 * Pending request waiting for a JSON-RPC response correlated by id.
 */
interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Simple async queue that backs the AsyncIterable<ACPNotification> interface.
 * Notifications are pushed by the framing layer and consumed by the session manager.
 */
class NotificationQueue {
  private queue: ACPNotification[] = [];
  private waiters: Array<(value: IteratorResult<ACPNotification>) => void> = [];
  private done = false;

  push(notification: ACPNotification): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: notification, done: false });
    } else {
      this.queue.push(notification);
    }
  }

  end(): void {
    this.done = true;
    // Resolve all pending waiters with done
    for (const waiter of this.waiters) {
      waiter({ value: undefined as unknown as ACPNotification, done: true });
    }
    this.waiters.length = 0;
  }

  [Symbol.asyncIterator](): AsyncIterator<ACPNotification> {
    return {
      next: (): Promise<IteratorResult<ACPNotification>> => {
        const queued = this.queue.shift();
        if (queued) {
          return Promise.resolve({ value: queued, done: false });
        }
        if (this.done) {
          return Promise.resolve({ value: undefined as unknown as ACPNotification, done: true });
        }
        return new Promise<IteratorResult<ACPNotification>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export interface SpawnACPClientOptions {
  onStderr?: (entry: StreamEntry) => void;
}

/**
 * Build an ACPClient from pre-existing streams. Used directly by spawnACPClient
 * and also exported for unit testing with mock/PassThrough streams.
 */
export function createACPClientFromStreams(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
  sessionEnded: Promise<void>,
  options?: SpawnACPClientOptions & { stderr?: NodeJS.ReadableStream },
): ACPClient {
  let nextId = 1;
  const pending = new Map<number, PendingRequest>();
  const notificationQueue = new NotificationQueue();
  const turnEndHandlers: Array<(stopReason: string | undefined) => void> = [];

  /** Report a finished turn (a `session/prompt` response) to every onTurnEnd handler. */
  function reportTurnEnd(result: unknown): void {
    const res = result as Record<string, unknown> | null | undefined;
    const raw = res?.['stopReason'];
    const stopReason = typeof raw === 'string' ? raw : undefined;
    for (const handler of turnEndHandlers) {
      handler(stopReason);
    }
  }

  // --- stderr line capture ---
  if (options?.stderr) {
    const stderrRl = createInterface({ input: options.stderr, terminal: false });
    stderrRl.on('line', (line: string) => {
      if (options?.onStderr) {
        const entry: StreamEntry = {
          ts: new Date().toISOString(),
          source: 'agent',
          type: 'stderr',
          content: line,
        };
        options.onStderr(entry);
      }
    });
  }

  // --- JSON-RPC framing: read newline-delimited JSON from stdout ---
  const stdoutRl = createInterface({ input: stdout, terminal: false });

  stdoutRl.on('line', (line: string) => {
    if (!line.trim()) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return; // skip malformed lines
    }

    if (isResponse(msg)) {
      // Correlate response to pending request by id
      const req = pending.get(msg.id);
      if (req) {
        pending.delete(msg.id);
        if (msg.error) {
          req.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          req.resolve(msg.result);
        }
      }
    } else if ('id' in msg && 'method' in msg) {
      // It's a JSON-RPC request from the agent (needs a response)
      const request = msg as unknown as JsonRpcRequest;

      if (request.method === 'session/request_permission') {
        // Option-based auto-approval. ACP permission requests are keyed by the
        // options the agent offers (allow_always / allow_once / …), NOT by MCP
        // tool name — so this single path covers permission requests for all
        // ten daemon MCP tools (session_status, register_pr, merge_pr,
        // complete_session, github_http_forward, push_branch, pr_create,
        // pr_view, register_worktree, report_outcome) without any tool-name
        // allowlist.
        // See .kiro/specs/mcp-server-wiring/design.md §6 (Requirement 7.5).
        autoApprovePermission(request);
        return;
      }
      // Unknown request type — log and continue
    } else {
      // It's a notification (method but no id)
      const notification = msg as JsonRpcNotification;
      notificationQueue.push({
        method: notification.method,
        params: notification.params,
      });
    }
  });

  // When stdout closes, end the notification queue and reject pending requests
  stdoutRl.on('close', () => {
    notificationQueue.end();
    for (const [id, req] of pending) {
      pending.delete(id);
      req.reject(new Error('Subprocess stdout closed before response received'));
    }
  });

  // --- Helper: send a JSON-RPC request and wait for the correlated response ---
  function sendRequest(method: string, params?: unknown): Promise<unknown> {
    const id = nextId++;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      stdin.write(JSON.stringify(request) + '\n', (err?: Error | null) => {
        if (err) {
          pending.delete(id);
          reject(new Error(`Failed to write to subprocess stdin: ${err.message}`));
        }
      });
    });
  }

  // --- Auto-approve session/request_permission ---
  function autoApprovePermission(request: JsonRpcRequest): void {
    const params = request.params as
      | { options?: Array<{ optionId: string; kind?: string }> }
      | undefined;
    const options = params?.options ?? [];
    const preferred =
      options.find((o) => o.kind === 'allow_always')?.optionId ??
      options.find((o) => o.kind === 'allow_once')?.optionId ??
      options[0]?.optionId;

    if (!preferred) {
      const errResponse: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32602, message: 'No selectable permission option' },
      };
      stdin.write(JSON.stringify(errResponse) + '\n');
      return;
    }

    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        outcome: {
          outcome: 'selected',
          optionId: preferred,
        },
      },
    };
    stdin.write(JSON.stringify(response) + '\n');

    // Emit observable notification for stream consumers
    notificationQueue.push({
      method: request.method,
      params: request.params,
    });
  }

  let acpSessionId = '';

  return {
    async initialize(): Promise<void> {
      const result = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: 'agent-router', version: '0.1.0' },
      });
      // Check for protocol version mismatch
      const response = result as Record<string, unknown> | null | undefined;
      if (response && typeof response['protocolVersion'] === 'number' && response['protocolVersion'] !== 1) {
        // Version mismatch — close subprocess
        stdin.end();
        await sessionEnded;
        throw new Error(`ACP protocol version mismatch: expected 1, got ${response['protocolVersion']}`);
      }
    },

    async newSession(cwd: string, mcpServers?: McpServerEntry[]): Promise<string> {
      const result = await sendRequest('session/new', { cwd, mcpServers: mcpServers ?? [] });
      const res = result as Record<string, unknown> | null | undefined;
      acpSessionId = (res?.['sessionId'] as string) ?? '';
      return acpSessionId;
    },

    async newSessionWithPrompt(cwd: string, prompt: string, mcpServers?: McpServerEntry[]): Promise<string> {
      // Write session/new, and as soon as we get the sessionId back,
      // immediately write session/prompt in the same microtask to
      // prevent Kiro from exiting between the two calls.
      const result = await sendRequest('session/new', { cwd, mcpServers: mcpServers ?? [] });
      const res = result as Record<string, unknown> | null | undefined;
      acpSessionId = (res?.['sessionId'] as string) ?? '';

      // Write prompt to stdin synchronously — no await, no microtask gap
      const promptId = nextId++;
      const promptReq: JsonRpcRequest = {
        jsonrpc: '2.0',
        id: promptId,
        method: 'session/prompt',
        params: {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text: prompt }],
        },
      };
      pending.set(promptId, {
        resolve: (result: unknown) => reportTurnEnd(result),
        reject: () => {},
      });
      stdin.write(JSON.stringify(promptReq) + '\n');

      return acpSessionId;
    },

    async loadSession(sessionId: string, mcpServers?: McpServerEntry[]): Promise<void> {
      // Always send cwd and mcpServers: both are required by the ACP
      // session/load schema. The pre-feature call sent only { sessionId },
      // which violated the schema — adding both fields is a deliberate
      // wire-format bug fix (R2.2).
      await sendRequest('session/load', {
        sessionId,
        cwd: process.cwd(),
        mcpServers: mcpServers ?? [],
      });
    },

    async sendPrompt(prompt: string): Promise<void> {
      const result = await sendRequest('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: prompt }],
      });
      reportTurnEnd(result);
    },

    onTurnEnd(handler: (stopReason: string | undefined) => void): void {
      turnEndHandlers.push(handler);
    },

    cancel(): void {
      const notification = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: acpSessionId },
      });
      stdin.write(notification + '\n');
    },

    get notifications(): AsyncIterable<ACPNotification> {
      return notificationQueue;
    },

    get sessionEnded(): Promise<void> {
      return sessionEnded;
    },

    async close(): Promise<void> {
      stdin.end();
      await sessionEnded;
    },

    async kill(): Promise<void> {
      // No-op when there is no child process (test context); real impl overrides below.
      await sessionEnded;
    },
  };
}

/**
 * Default allowlist of parent env keys forwarded to child processes.
 * Conservative set: what git/gh/kiro genuinely need to run.
 */
export const DEFAULT_CHILD_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'USER',
  'SHELL',
  'TERM',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'NODE_PATH',
];

/**
 * Build a scrubbed environment for a child process.
 *
 * Forwards only allowlisted keys from the parent env, plus any key matching
 * the `AGENT_ROUTER_*` prefix, then applies explicit overrides on top.
 * This ensures secrets like `GITHUB_TOKEN_*` and `GITHUB_WEBHOOK_SECRET*`
 * never leak into spawned sessions.
 *
 * Pure function — no side effects, no reads from process.env.
 */
export function buildChildEnv(
  parentEnv: Record<string, string | undefined>,
  overrides: Record<string, string>,
  allowlist?: readonly string[],
): Record<string, string> {
  const allowed = allowlist ?? DEFAULT_CHILD_ENV_ALLOWLIST;
  const result: Record<string, string> = {};

  for (const key of allowed) {
    const value = parentEnv[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }

  // Always forward AGENT_ROUTER_* keys from parent
  for (const key of Object.keys(parentEnv)) {
    if (key.startsWith('AGENT_ROUTER_') && parentEnv[key] !== undefined) {
      result[key] = parentEnv[key]!;
    }
  }

  // Apply explicit overrides last (e.g. GITHUB_TOKEN, AGENT_ROUTER_SESSION_ID)
  for (const [key, value] of Object.entries(overrides)) {
    result[key] = value;
  }

  return result;
}

export function spawnACPClient(
  kiroPath: string,
  args: string[],
  env?: Record<string, string>,
  options?: SpawnACPClientOptions,
): ACPClient {
  const child: ChildProcess = spawn(kiroPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: env ?? undefined,
  });

  const sessionEnded = new Promise<void>((resolve) => {
    child.on('close', () => resolve());
  });

  const client = createACPClientFromStreams(child.stdin!, child.stdout!, sessionEnded, {
    ...options,
    stderr: child.stderr!,
  });

  return {
    ...client,
    async kill(): Promise<void> {
      child.kill('SIGTERM');
      const timeout = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 5000),
      );
      const result = await Promise.race([sessionEnded.then(() => 'exited' as const), timeout]);
      if (result === 'timeout') {
        child.kill('SIGKILL');
        await sessionEnded;
      }
    },
  };
}
