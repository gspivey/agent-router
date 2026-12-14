/**
 * Tier 1 tests: `start_continuous` IPC op (P2.67b).
 *
 * The op refuses an unknown repo, a repo that is not `continuous: true`, a repo
 * with a run already running, a repo with an active session, and a repo with no
 * cron entry. Otherwise it calls `startRun(cronEntry, repoConfig, 'cli')`.
 *
 * Uses a stub ContinuousRunner and SessionManager; requests go over a real Unix socket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { createCliServer, type CliServer } from '../../src/cli-server.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { SessionFiles } from '../../src/session-files.js';
import type { ContinuousRunner, ContinuousRunState } from '../../src/continuous-runner.js';
import type { AgentRouterConfig } from '../../src/config.js';
import type { Logger } from '../../src/log.js';

const REPO = 'myorg/myrepo';

interface Stubs {
  startRun: ReturnType<typeof vi.fn>;
  runner: ContinuousRunner;
  sessionMgr: SessionManager;
  hasActive: ReturnType<typeof vi.fn>;
}

function makeConfig(opts: { continuous?: boolean; withCron?: boolean } = {}): AgentRouterConfig {
  const { continuous = true, withCron = true } = opts;
  return {
    repos: [{ owner: 'myorg', name: 'myrepo', continuous, baseBranch: 'development' }],
    cron: withCron
      ? [{ name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: '/tmp/prompt.md' }]
      : [],
  } as unknown as AgentRouterConfig;
}

function makeStubs(runningState: ContinuousRunState | null = null): Stubs {
  const startRun = vi.fn().mockResolvedValue(undefined);
  const runner = {
    startRun,
    getRunState: vi.fn().mockReturnValue(runningState),
  } as unknown as ContinuousRunner;
  const hasActive = vi.fn().mockReturnValue(false);
  const sessionMgr = { hasActiveSessionForRepo: hasActive } as unknown as SessionManager;
  return { startRun, runner, sessionMgr, hasActive };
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

async function startServer(stubs: Stubs, config: AgentRouterConfig): Promise<void> {
  server = createCliServer({
    socketPath,
    sessionMgr: stubs.sessionMgr,
    sessionFiles: {} as unknown as SessionFiles,
    log: makeLogger(),
    continuousRunner: stubs.runner,
    getConfig: () => config,
  });
  await server.start();
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-start-continuous-'));
  socketPath = path.join(tmpDir, 'sock');
});

afterEach(async () => {
  if (server) await server.shutdown();
  server = undefined;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('start_continuous op', () => {
  it('starts the run with trigger cli using the repo config and its cron entry', async () => {
    const stubs = makeStubs();
    const config = makeConfig();
    await startServer(stubs, config);

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(res).toEqual({ ok: true });
    expect(stubs.startRun).toHaveBeenCalledTimes(1);
    expect(stubs.startRun).toHaveBeenCalledWith(
      config.cron[0],
      config.repos[0],
      'cli',
    );
  });

  it('refuses a repo that is not continuous: true', async () => {
    const stubs = makeStubs();
    await startServer(stubs, makeConfig({ continuous: false }));

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(String(res['error'])).toMatch(/not a continuous repo/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('refuses when a run is already running for the repo', async () => {
    const running = { status: 'running' } as ContinuousRunState;
    const stubs = makeStubs(running);
    await startServer(stubs, makeConfig());

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(String(res['error'])).toMatch(/already running/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('starts a run over a stopped one (stopped runs are not refused)', async () => {
    const stopped = { status: 'stopped' } as ContinuousRunState;
    const stubs = makeStubs(stopped);
    await startServer(stubs, makeConfig());

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(res).toEqual({ ok: true });
    expect(stubs.startRun).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'cli');
  });

  it('refuses when an active session already exists for the repo', async () => {
    const stubs = makeStubs();
    stubs.hasActive.mockReturnValue(true);
    await startServer(stubs, makeConfig());

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(String(res['error'])).toMatch(/Active session already exists/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('refuses a repo with no cron entry', async () => {
    const stubs = makeStubs();
    await startServer(stubs, makeConfig({ withCron: false }));

    const res = await ipcRequest({ op: 'start_continuous', repo: REPO });

    expect(String(res['error'])).toMatch(/No cron entry/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('refuses an unknown repo', async () => {
    const stubs = makeStubs();
    await startServer(stubs, makeConfig());

    const res = await ipcRequest({ op: 'start_continuous', repo: 'other/repo' });

    expect(String(res['error'])).toMatch(/is not configured/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('refuses a missing repo parameter', async () => {
    const stubs = makeStubs();
    await startServer(stubs, makeConfig());

    const res = await ipcRequest({ op: 'start_continuous' });

    expect(String(res['error'])).toMatch(/Missing or empty "repo"/);
    expect(stubs.startRun).not.toHaveBeenCalled();
  });

  it('reads config at call time: a hot-reloaded continuous flag takes effect', async () => {
    const stubs = makeStubs();
    let config = makeConfig({ continuous: false });
    server = createCliServer({
      socketPath,
      sessionMgr: stubs.sessionMgr,
      sessionFiles: {} as unknown as SessionFiles,
      log: makeLogger(),
      continuousRunner: stubs.runner,
      getConfig: () => config,
    });
    await server.start();

    const before = await ipcRequest({ op: 'start_continuous', repo: REPO });
    expect(String(before['error'])).toMatch(/not a continuous repo/);

    config = makeConfig({ continuous: true });
    const after = await ipcRequest({ op: 'start_continuous', repo: REPO });
    expect(after).toEqual({ ok: true });
  });
});
