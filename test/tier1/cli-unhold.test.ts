/**
 * Tier 1 tests: `unhold` IPC op (papercuts W2 task 13.1, requirements 5.10, 5.11, 5.12, 5.14).
 *
 * The op sets `blocked.released_at` on the unreleased blocked sessions of a repo (only the
 * named item when `item` is given), refuses a repo that is not configured, and never touches
 * the continuous runner, so a stopped run stays stopped.
 *
 * Uses stub session files, a stub ContinuousRunner and a real Unix socket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { createCliServer, type CliServer } from '../../src/cli-server.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { SessionFiles, SessionMeta, BlockedReleaseWriter } from '../../src/session-files.js';
import type { ContinuousRunner, ContinuousRunState } from '../../src/continuous-runner.js';
import type { AgentRouterConfig } from '../../src/config.js';
import type { Logger } from '../../src/log.js';

const REPO = 'my-org/my-repo';

function blockedSession(id: string, createdAt: number, blocked: { item?: string }): SessionMeta {
  return {
    session_id: id,
    original_prompt: 'p',
    repo: REPO,
    status: 'blocked',
    created_at: createdAt,
    completed_at: createdAt + 1,
    prs: [],
    blocked: { ...blocked, reason_code: 'toolchain', question: 'q' },
  } as unknown as SessionMeta;
}

function makeConfig(): AgentRouterConfig {
  return {
    repos: [{ owner: 'my-org', name: 'my-repo', continuous: true, baseBranch: 'development' }],
    cron: [{ name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: '/tmp/prompt.md' }],
  } as unknown as AgentRouterConfig;
}

interface Stubs {
  writes: Array<{ id: string; at: number }>;
  writer: BlockedReleaseWriter;
  sessionFiles: SessionFiles;
  runner: ContinuousRunner;
  startRun: ReturnType<typeof vi.fn>;
  requestStop: ReturnType<typeof vi.fn>;
  runState: ContinuousRunState;
}

/** Stub session files: the writer records each release and applies it to the in-memory list. */
function makeStubs(sessions: SessionMeta[], runStatus: ContinuousRunState['status'] = 'stopped'): Stubs {
  const writes: Array<{ id: string; at: number }> = [];
  const writer: BlockedReleaseWriter = {
    writeBlockedReleasedAt(id: string, at: number): void {
      writes.push({ id, at });
      const target = sessions.find((s) => s.session_id === id);
      if (target?.blocked) target.blocked.released_at = at;
    },
  };
  const sessionFiles = { listSessions: (): SessionMeta[] => sessions } as unknown as SessionFiles;
  const startRun = vi.fn().mockResolvedValue(undefined);
  const requestStop = vi.fn();
  const runState = { status: runStatus } as unknown as ContinuousRunState;
  const runner = {
    startRun,
    requestStop,
    getRunState: vi.fn().mockReturnValue(runState),
  } as unknown as ContinuousRunner;
  return { writes, writer, sessionFiles, runner, startRun, requestStop, runState };
}

function makeLogger(): Logger {
  const noop = (): void => {};
  const log = { debug: noop, info: noop, warn: noop, error: noop, child: () => log };
  return log as unknown as Logger;
}

let tmpDir: string;
let socketPath: string;
let server: CliServer | undefined;

async function ipcRequest(req: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = '';
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          socket.destroy();
          resolve(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(JSON.stringify(req) + '\n');
    });
  });
}

async function startServer(stubs: Stubs, config: AgentRouterConfig = makeConfig()): Promise<void> {
  server = createCliServer({
    socketPath,
    sessionMgr: {} as unknown as SessionManager,
    sessionFiles: stubs.sessionFiles,
    log: makeLogger(),
    continuousRunner: stubs.runner,
    getConfig: () => config,
    blockedReleaseWriter: stubs.writer,
  });
  await server.start();
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-unhold-'));
  socketPath = path.join(tmpDir, 'sock');
});

afterEach(async () => {
  if (server) await server.shutdown();
  server = undefined;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('unhold op', () => {
  it('testUnholdReleasesNamedItem', async () => {
    const sessions = [
      blockedSession('s1', 100, { item: '151a' }),
      blockedSession('s2', 200, { item: '151b' }),
    ];
    const stubs = makeStubs(sessions);
    await startServer(stubs);

    const before = Math.floor(Date.now() / 1000);
    const res = await ipcRequest({ op: 'unhold', repo: REPO, item: '151a' });

    expect(res).toEqual({ ok: true, released: 1 });
    expect(stubs.writes.map((w) => w.id)).toEqual(['s1']);
    expect(stubs.writes[0]?.at).toBeGreaterThanOrEqual(before);
    expect(sessions[1]?.blocked?.released_at).toBeUndefined();
  });

  it('testUnholdWithoutItemReleasesAll', async () => {
    const sessions = [
      blockedSession('s1', 100, { item: '151a' }),
      blockedSession('s2', 200, { item: '151b' }),
      blockedSession('s3', 300, {}),
    ];
    const stubs = makeStubs(sessions);
    await startServer(stubs);

    const res = await ipcRequest({ op: 'unhold', repo: REPO });

    expect(res).toEqual({ ok: true, released: 3 });
    expect(stubs.writes.map((w) => w.id).sort()).toEqual(['s1', 's2', 's3']);
  });

  it('testUnholdUnknownRepoErrors', async () => {
    const stubs = makeStubs([blockedSession('s1', 100, { item: '151a' })]);
    await startServer(stubs);

    const res = await ipcRequest({ op: 'unhold', repo: 'other-org/other-repo' });

    expect(res).toEqual({ error: 'Repo "other-org/other-repo" is not configured' });
    expect(stubs.writes).toEqual([]);
  });

  it('testUnholdLeavesStoppedRunStopped', async () => {
    const stubs = makeStubs([blockedSession('s1', 100, { item: '151a' })], 'stopped');
    await startServer(stubs);

    const res = await ipcRequest({ op: 'unhold', repo: REPO, item: '151a' });

    expect(res).toEqual({ ok: true, released: 1 });
    expect(stubs.startRun).not.toHaveBeenCalled();
    expect(stubs.requestStop).not.toHaveBeenCalled();
    expect(stubs.runState.status).toBe('stopped');
  });

  it('refuses when no blocked release writer is wired', async () => {
    const stubs = makeStubs([blockedSession('s1', 100, { item: '151a' })]);
    server = createCliServer({
      socketPath,
      sessionMgr: {} as unknown as SessionManager,
      sessionFiles: stubs.sessionFiles,
      log: makeLogger(),
      continuousRunner: stubs.runner,
      getConfig: () => makeConfig(),
    });
    await server.start();

    const res = await ipcRequest({ op: 'unhold', repo: REPO });

    expect(res).toEqual({ error: 'unhold is not available' });
  });
});
