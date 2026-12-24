/**
 * Tier 1 tests: pacing hold in the continuous runner (papercuts W4, task 8.1).
 *
 * A continuous run whose spawn is gated by the owner's usage file is held (no session, phase
 * `held_pacing`) and re-checked every PACING_CHECK_INTERVAL_MINUTES. Uses fake timers and the
 * same stubs as continuous-runner.test.ts; the pacing file is a real file in a temp directory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContinuousRunner, PACING_CHECK_INTERVAL_MINUTES } from '../../src/continuous-runner.js';
import type { ContinuousRunner } from '../../src/continuous-runner.js';
import type { SessionManager, SessionHandle } from '../../src/session-mgr.js';
import type { GitHubClient } from '../../src/github.js';
import type { Logger } from '../../src/log.js';
import type { AgentRouterConfig, RepoConfig } from '../../src/config.js';
import { makeSessionFilesStub } from './support/session-files-stub.js';

const MIN = 60_000;
const REPO_KEY = 'myorg/myrepo';
const ROADMAP = '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n';

function makeLogger(): Logger & { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> } {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger & { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };
}

function makeGitHub(): GitHubClient {
  return {
    getPullState: vi.fn().mockRejectedValue(new Error('not used')),
    mergePullRequest: vi.fn().mockRejectedValue(new Error('not used')),
    getCheckRunsForRef: vi.fn().mockResolvedValue([]),
    getFileContents: vi.fn().mockResolvedValue(ROADMAP),
  };
}

function makeSessionMgr(): SessionManager & { createSessionCalls: Array<{ repo: string }> } {
  const createSessionCalls: Array<{ repo: string }> = [];
  return {
    createSessionCalls,
    async createSession(_prompt: string, repo?: string): Promise<SessionHandle> {
      createSessionCalls.push({ repo: repo ?? '' });
      return { sessionId: `sess-${createSessionCalls.length}` } as SessionHandle;
    },
    hasActiveSessionForRepo: vi.fn().mockReturnValue(false),
  } as unknown as SessionManager & { createSessionCalls: Array<{ repo: string }> };
}

function makeConfig(opts: { pacingFilePath?: string; adapterType?: 'opencode' } = {}): AgentRouterConfig {
  const repo: Record<string, unknown> = { owner: 'myorg', name: 'myrepo', continuous: true, baseBranch: 'development' };
  if (opts.adapterType !== undefined) repo['adapter'] = { type: opts.adapterType };
  const config: Record<string, unknown> = { minFreeDiskGb: 0, repos: [repo] };
  if (opts.pacingFilePath !== undefined) {
    config['pacing'] = { pacingFilePath: opts.pacingFilePath, pauseAt5h: 0.9, pauseAt7d: 0.9 };
  }
  return config as unknown as AgentRouterConfig;
}


let tmpDir: string;
let promptFile: string;
let pacingPath: string;

/** Writes the usage file with `t` = now, so it is fresh at the current fake time. */
function writePacing(pct5h: number, pct7d = 0.1): void {
  fs.writeFileSync(pacingPath, JSON.stringify({ t: Math.floor(Date.now() / 1000), pct_5h: pct5h, pct_7d: pct7d }));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-pacing-test-'));
  promptFile = path.join(tmpDir, 'prompt.md');
  pacingPath = path.join(tmpDir, 'pacing.json');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const CRON_ENTRY = { name: 'nightly', schedule: '0 2 * * *', repo: REPO_KEY, promptFile: '' };

function build(config: AgentRouterConfig, log: Logger = makeLogger(), github: GitHubClient = makeGitHub()) {
  const mgr = makeSessionMgr();
  const runner = createContinuousRunner({
    getConfig: () => config,
    sessionFiles: makeSessionFilesStub(),
    sessionMgr: mgr,
    github,
    log,
  });
  return { mgr, runner, log };
}

async function startHeld(
  runner: ContinuousRunner,
  repoConfig: RepoConfig = { owner: 'myorg', name: 'myrepo', baseBranch: 'development' },
): Promise<void> {
  await runner.startRun({ ...CRON_ENTRY, promptFile }, repoConfig, 'cron');
}

describe('pacing hold: first spawn', () => {
  it('holds a blocked first spawn: no session, phase held_pacing, run still running', async () => {
    writePacing(0.95);
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }));

    await startHeld(runner);

    expect(mgr.createSessionCalls).toHaveLength(0);
    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('running');
    expect(state!.phase).toBe('held_pacing');
    expect(state!.current_session_id).toBeNull();
  });

  it('releases after one re-check interval once the file is below the threshold', async () => {
    writePacing(0.95);
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }));
    await startHeld(runner);

    writePacing(0.5);
    await vi.advanceTimersByTimeAsync(PACING_CHECK_INTERVAL_MINUTES * MIN - 1);
    expect(mgr.createSessionCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(mgr.createSessionCalls).toHaveLength(1);
    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('running');
    expect(state!.phase).toBe('session_active');
    expect(state!.current_session_id).toBe('sess-1');
  });

  it('is still held after a re-check while the file remains blocked', async () => {
    writePacing(0.95);
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }));
    await startHeld(runner);

    await vi.advanceTimersByTimeAsync(PACING_CHECK_INTERVAL_MINUTES * MIN);
    expect(mgr.createSessionCalls).toHaveLength(0);
    expect(runner.getRunState(REPO_KEY)!.phase).toBe('held_pacing');
    expect(runner.getRunState(REPO_KEY)!.status).toBe('running');

    // The re-check is a retry continuation: it does not trip no_progress on the unchanged ROADMAP.
    await vi.advanceTimersByTimeAsync(PACING_CHECK_INTERVAL_MINUTES * MIN);
    expect(mgr.createSessionCalls).toHaveLength(0);
    expect(runner.getRunState(REPO_KEY)!.status).toBe('running');
  });

  it('gates the second spawn of a run too (a merged item continues only when released)', async () => {
    writePacing(0.1);
    // The first fetch (startRun) is the old ROADMAP; after the merge the item is ticked, so the
    // continuation passes the no-progress check and reaches the gate.
    const github = makeGitHub();
    (github.getFileContents as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(ROADMAP)
      .mockResolvedValue('### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n');
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }), makeLogger(), github);
    await startHeld(runner); // not blocked: first session created
    expect(mgr.createSessionCalls).toHaveLength(1);

    writePacing(0.95);
    runner.notifySessionEnded('sess-1', REPO_KEY, 'merged');
    // Fire the zero-delay continuation, then let its ROADMAP fetch settle.
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(mgr.createSessionCalls).toHaveLength(1);
    expect(runner.getRunState(REPO_KEY)!.phase).toBe('held_pacing');
    expect(runner.getRunState(REPO_KEY)!.status).toBe('running');
  });
});

describe('pacing hold: stop and shutdown', () => {
  it('requestStop while held stops the run at once with operator_request and no timer fires later', async () => {
    writePacing(0.95);
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }));
    await startHeld(runner);

    runner.requestStop(REPO_KEY);

    expect(runner.getRunState(REPO_KEY)!.status).toBe('stopped');
    expect(runner.getRunState(REPO_KEY)!.stop_reason).toBe('operator_request');

    writePacing(0.1);
    await vi.advanceTimersByTimeAsync(PACING_CHECK_INTERVAL_MINUTES * MIN * 2);
    expect(mgr.createSessionCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shutdown while held clears the re-check timer', async () => {
    writePacing(0.95);
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath }));
    await startHeld(runner);

    await runner.shutdown();
    writePacing(0.1);
    await vi.advanceTimersByTimeAsync(PACING_CHECK_INTERVAL_MINUTES * MIN * 2);

    expect(mgr.createSessionCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('pacing hold: exemptions and absent config', () => {
  it('an opencode repo spawns despite a blocked file, even when startRun gets a stale repoConfig', async () => {
    writePacing(0.95);
    // The current config selects opencode; the startRun argument has no adapter (a stale startup copy).
    const { mgr, runner } = build(makeConfig({ pacingFilePath: pacingPath, adapterType: 'opencode' }));

    await startHeld(runner);

    expect(mgr.createSessionCalls).toHaveLength(1);
    expect(runner.getRunState(REPO_KEY)!.phase).toBe('session_active');
  });

  it('an opencode repo reads no pacing file and logs no pacing warning', async () => {
    const log = makeLogger();
    // The path does not exist: reading it would log "pacing file unreadable".
    const { mgr, runner } = build(
      makeConfig({ pacingFilePath: path.join(tmpDir, 'missing.json'), adapterType: 'opencode' }),
      log,
    );

    await startHeld(runner);

    expect(mgr.createSessionCalls).toHaveLength(1);
    const pacingWarnings = log.warn.mock.calls.filter((c) => String(c[0]).includes('pacing'));
    expect(pacingWarnings).toHaveLength(0);
  });

  it('with no pacing block the runner reads no pacing file and logs no pacing line', async () => {
    const log = makeLogger();
    const { mgr, runner } = build(makeConfig(), log);

    await startHeld(runner);

    expect(mgr.createSessionCalls).toHaveLength(1);
    const pacingLines = [...log.info.mock.calls, ...log.warn.mock.calls]
      .filter((c) => String(c[0]).toLowerCase().includes('pacing'));
    expect(pacingLines).toHaveLength(0);
  });

  it('a held run is gone after a restart: a fresh runner lists no entry for the repo', async () => {
    writePacing(0.95);
    const config = makeConfig({ pacingFilePath: pacingPath });
    const first = build(config);
    await startHeld(first.runner);
    expect(first.runner.getRunState(REPO_KEY)!.phase).toBe('held_pacing');

    const second = build(config);
    expect(second.runner.listRuns()).toEqual([]);
    expect(second.runner.getRunState(REPO_KEY)).toBeNull();
  });
});
