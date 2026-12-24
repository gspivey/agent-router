/**
 * Tier 1 tests: ContinuousRunner unit tests.
 * Task 1.6 (runner portion)
 *
 * Uses minimal stubs for SessionManager, GitHubClient, and Logger.
 * Uses vitest fake timers to control setTimeout(0) calls deterministically.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContinuousRunner, retryDelayMs } from '../../src/continuous-runner.js';
import type { ContinuousRunner } from '../../src/continuous-runner.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { GitHubClient } from '../../src/github.js';
import type { Logger } from '../../src/log.js';
import type { AgentRouterConfig } from '../../src/config.js';
import { BLOCKED_STATUS } from '../../src/session-files.js';
import type { SessionMeta } from '../../src/session-files.js';
import { makeSessionFilesStub } from './support/session-files-stub.js';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

function makeLogger(): Logger {
  const log: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;
  return log;
}

function makeGitHub(roadmapContent: string | Error = '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'): GitHubClient {
  return {
    getPullState: vi.fn().mockRejectedValue(new Error('not used')),
    mergePullRequest: vi.fn().mockRejectedValue(new Error('not used')),
    getCheckRunsForRef: vi.fn().mockResolvedValue([]),
    getFileContents: vi.fn().mockImplementation(async () => {
      if (roadmapContent instanceof Error) throw roadmapContent;
      return roadmapContent;
    }),
  };
}

function makeSessionMgr(): SessionManager & {
  createSessionCalls: Array<{ prompt: string; repo: string; item?: string }>;
  hasActiveFor: Set<string>;
} {
  const createSessionCalls: Array<{ prompt: string; repo: string; item?: string }> = [];
  const hasActiveFor = new Set<string>();

  const mgr: SessionManager & { createSessionCalls: typeof createSessionCalls; hasActiveFor: typeof hasActiveFor } = {
    createSessionCalls,
    hasActiveFor,
    async createSession(prompt: string, repo?: string, _readRepos?: string[], item?: string) {
      createSessionCalls.push({ prompt, repo: repo ?? '', ...(item !== undefined ? { item } : {}) });
      return { sessionId: `sess-${createSessionCalls.length}` } as import('../../src/session-mgr.js').SessionHandle;
    },
    hasActiveSessionForRepo(repo: string): boolean {
      return hasActiveFor.has(repo);
    },
    // Stub out other methods (not used by runner)
    getActiveSession: vi.fn().mockReturnValue(null),
    injectPrompt: vi.fn().mockResolvedValue(undefined),
    terminateSession: vi.fn().mockResolvedValue(undefined),
    registerPR: vi.fn().mockReturnValue(undefined),
    completeSession: vi.fn().mockResolvedValue(undefined),
    mergePR: vi.fn().mockResolvedValue(undefined),
    getSessionRepo: vi.fn().mockReturnValue(undefined),
    getSessionReadRepos: vi.fn().mockReturnValue([]),
    getWorktreePath: vi.fn().mockReturnValue(undefined),
    getActiveWorkerSessionCount: vi.fn().mockReturnValue(0),
    resumeSessions: vi.fn().mockResolvedValue({ resumed: 0, terminated: 0 }),
    shutdown: vi.fn().mockResolvedValue(undefined),
    validateCapToken: vi.fn().mockReturnValue(false),
    setCapToken: vi.fn(),
  } as unknown as SessionManager & { createSessionCalls: typeof createSessionCalls; hasActiveFor: typeof hasActiveFor };

  return mgr;
}

function makeConfig(overrides: Partial<AgentRouterConfig['repos'][0]> = {}): AgentRouterConfig {
  return {
    minFreeDiskGb: 0,
    repos: [{
      owner: 'myorg',
      name: 'myrepo',
      continuous: true,
      baseBranch: 'development',
      ...overrides,
    }],
  } as unknown as AgentRouterConfig;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let tmpDir: string;
let promptFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-runner-test-'));
  promptFile = path.join(tmpDir, 'prompt.md');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const CRON_ENTRY = {
  name: 'nightly',
  schedule: '0 2 * * *',
  repo: 'myorg/myrepo',
  promptFile: '',
};

// ---------------------------------------------------------------------------
// startRun tests
// ---------------------------------------------------------------------------

describe('startRun', () => {
  it('creates a session and transitions to session_active phase', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(1);
    const state = runner.getRunState('myorg/myrepo');
    expect(state).not.toBeNull();
    expect(state!.status).toBe('running');
    expect(state!.phase).toBe('session_active');
    expect(state!.items_completed).toBe(0);
    expect(state!.current_session_id).toBe('sess-1');
  });

  it('skips a second startRun for the same repo when already running', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Second startRun should be skipped
    expect(mgr.createSessionCalls).toHaveLength(1);
  });

  it('stops with item_failed and re-throws when createSession throws', async () => {
    const mgr = makeSessionMgr();
    vi.spyOn(mgr, 'createSession').mockRejectedValue(new Error('spawn failed'));

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });

    const entry = { ...CRON_ENTRY, promptFile };
    await expect(
      runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron')
    ).rejects.toThrow('spawn failed');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('item_failed');
  });

  it('testRunnerPassesItemToCreateSession: the first open item is written to meta through createSession', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub('### 151a.\n- [x] Done\n### 151b.\n- [ ] Next\n');
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(1);
    expect(mgr.createSessionCalls[0]!.item).toBe('151b');
  });

  it('testRunnerPromptNamesItem: the spawned prompt contains the item line after the Repository line', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub('### 151a.\n- [ ] Work\n'),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls[0]!.prompt).toContain('Repository: myorg/myrepo\n\nWork on ROADMAP item 151a.\n');
  });

  it('testStartRunThrowsOnRoadmapFetchFailure: a failed ROADMAP fetch throws and records no run or session', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(new Error('network down')),
      log: makeLogger(),
    });

    await expect(
      runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron'),
    ).rejects.toThrow('network down');
    expect(mgr.createSessionCalls).toHaveLength(0);
    expect(runner.getRunState('myorg/myrepo')).toBeNull();
  });

  it('testStartRunStopsQueueEmptyWithoutOpenItem: no open item records the run stopped with queue_empty and spawns nothing', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub('### 151a.\n- [x] Done\n'),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(0);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('queue_empty');
  });

  it('testRunnerLogsSkippedTaskWithoutItem: an open task with no item heading is logged at warn and not picked', async () => {
    const mgr = makeSessionMgr();
    const log = makeLogger();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub('- [ ] Loose task\n### 151a.\n- [ ] Named task\n'),
      log,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls[0]!.item).toBe('151a');
    expect(log.warn).toHaveBeenCalledWith(
      'Continuous runner: skipped ROADMAP task with no item heading',
      { repo: 'myorg/myrepo', line: 1, task: 'Loose task' },
    );
  });
});

// ---------------------------------------------------------------------------
// notifySessionEnded tests
// ---------------------------------------------------------------------------

describe('notifySessionEnded', () => {
  it('increments items_completed on merged notification and schedules continuation', async () => {
    const mgr = makeSessionMgr();
    // startRun initial fetch: 2 unchecked; continuation fetch: 1 unchecked (one was ticked)
    const github = makeGitHub();
    let callCount = 0;
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'; // initial: 2 unchecked
      return '### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n'; // continuation: 1 unchecked (decreased!)
    });
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Notify that sess-1 ended with merged
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.items_completed).toBe(1);
    expect(state!.phase).toBe('pending');

    // Advance timers to fire the setTimeout(0)
    await vi.runAllTimersAsync();

    // A second session should have been created
    expect(mgr.createSessionCalls).toHaveLength(2);
  });

  it('stops with item_failed on a non-timeout, non-merged termination', async () => {
    const mgr = makeSessionMgr();
    const notify = vi.fn();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
      notify,
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'terminated_cli');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('item_failed');
    expect(state!.items_completed).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not count a non-merged termination as a completed item', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'failed');
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.items_completed).toBe(0);
  });

  it('is a no-op for an unknown repo', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });

    // Should not throw
    expect(() => runner.notifySessionEnded('sess-x', 'unknown/repo', 'merged')).not.toThrow();
  });

  it('is a no-op for a session_id not matching current_session_id', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Notify with a stale/different session ID
    runner.notifySessionEnded('stale-sess', 'myorg/myrepo', 'merged');

    // Should not increment or schedule anything
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.items_completed).toBe(0);
    expect(state!.phase).toBe('session_active');
  });

  it('stops with operator_request when stopRequested is set before merged notification', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.requestStop('myorg/myrepo');
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('operator_request');
  });
});

// ---------------------------------------------------------------------------
// requestStop tests
// ---------------------------------------------------------------------------

describe('requestStop', () => {
  it('sets stopRequested flag for a running run', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    runner.requestStop('myorg/myrepo');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.stopRequested).toBe(true);
  });

  it('clears pending timer and stops immediately when in pending phase', async () => {
    const mgr = makeSessionMgr();
    // Return a ROADMAP with one item ticked after start so continuation can proceed
    const github = makeGitHub('### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n');
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Trigger merged → pending phase (timer is queued but not yet fired)
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    const stateAfterNotify = runner.getRunState('myorg/myrepo');
    expect(stateAfterNotify!.phase).toBe('pending');

    // requestStop during pending phase should clear timer and stop immediately
    runner.requestStop('myorg/myrepo');

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('operator_request');

    // Advance timers — no second session should be created
    await vi.runAllTimersAsync();
    expect(mgr.createSessionCalls).toHaveLength(1); // Only the initial session
  });

  it('throws for unknown repo', () => {
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: makeSessionMgr() as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    expect(() => runner.requestStop('nonexistent/repo')).toThrow();
  });

  it('throws when run is already stopped', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Stop the run by having the session fail
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'failed');
    expect(runner.getRunState('myorg/myrepo')!.status).toBe('stopped');

    // requestStop on an already-stopped run should throw
    expect(() => runner.requestStop('myorg/myrepo')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// _continueRun: various stop conditions
// ---------------------------------------------------------------------------

describe('_continueRun internal stop conditions', () => {
  it('stops with queue_empty when ROADMAP has no unchecked items', async () => {
    const mgr = makeSessionMgr();
    // First call: 2 items unchecked (so no-progress check passes on second spawn)
    // After first session: ROADMAP is fully checked
    const github = makeGitHub();
    let callCount = 0;
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      callCount++;
      // startRun initial fetch: 1 unchecked; continuation fetch: 0 unchecked
      if (callCount === 1) return '### 1.\n- [ ] Task A\n'; // initial fetch in startRun
      if (callCount === 2) return '### 1.\n- [x] Task A\n'; // continuation after merged (unchecked: 0, decreased from 1)
      return '### 1.\n- [x] Task A\n';
    });

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('queue_empty');
  });

  it('testContinuationStopsQueueEmptyWithoutOpenItem: an unchecked task with no item is not picked, so the run stops queue_empty', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();
    let callCount = 0;
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      callCount++;
      // startRun: two open items under item 1. Continuation: one item is done and the other
      // sits under a non-item heading, so unchecked count drops but nothing can be picked.
      if (callCount === 1) return '### 1.\n- [ ] A\n- [ ] B\n';
      return '### 1.\n- [x] A\n### Notes\n- [ ] B\n';
    });

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    expect(mgr.createSessionCalls).toHaveLength(1);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('queue_empty');
  });

  it('stops with roadmap_fetch_failed on 429/5xx from GitHub', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();
    let callCount = 0;
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'; // initial startRun fetch
      const err = Object.assign(new Error('Rate limited'), { status: 429, body: '' });
      Object.setPrototypeOf(err, (await import('../../src/github.js')).GitHubApiError.prototype);
      throw err;
    });

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('roadmap_fetch_failed');
  });

  it('stops with item_failed on non-429/5xx GitHub error', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();
    let callCount = 0;
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n';
      throw new Error('network error');
    });

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('item_failed');
  });

  it('stops with no_progress when unchecked count has not decreased', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();
    // Both calls return 2 unchecked items — the session didn't tick anything
    vi.spyOn(github, 'getFileContents').mockResolvedValue('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n');

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('no_progress');
  });

  it('checks stopRequested after fetch and does not spawn', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();

    // Both fetches return the same unchecked count to trigger no_progress
    // (simulating that stopRequested is already true when _continueRun runs)
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      return '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n';
    });

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Request stop while session is active (phase = session_active)
    runner.requestStop('myorg/myrepo');
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.stopRequested).toBe(true);

    // Notify merged — since stopRequested is true, should stop with operator_request
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync();

    // Should not have spawned a second session
    expect(mgr.createSessionCalls).toHaveLength(1);

    const finalState = runner.getRunState('myorg/myrepo');
    expect(finalState!.status).toBe('stopped');
    expect(finalState!.stop_reason).toBe('operator_request');
  });
});

// ---------------------------------------------------------------------------
// listRuns tests
// ---------------------------------------------------------------------------

describe('listRuns', () => {
  it('returns all runs mapped to DTO (no internal fields)', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    const runs = runner.listRuns();
    expect(runs).toHaveLength(1);
    const dto = runs[0]!;

    // Should have DTO fields
    expect(dto.repo).toBe('myorg/myrepo');
    expect(dto.status).toBe('running');
    expect(dto.items_completed).toBe(0);
    expect(dto.current_session_id).toBe('sess-1');
    expect(typeof dto.started_at).toBe('number');

    // Should NOT have internal fields
    expect('phase' in dto).toBe(false);
    expect('stopRequested' in dto).toBe(false);
    expect('cronName' in dto).toBe(false);
    expect('promptFile' in dto).toBe(false);
    expect('unchecked_count_at_spawn' in dto).toBe(false);
  });

  it('returns stopped run with stop_reason and stopped_at', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'failed');

    const runs = runner.listRuns();
    const dto = runs[0]!;
    expect(dto.status).toBe('stopped');
    expect(dto.stop_reason).toBe('item_failed');
    expect(typeof dto.stopped_at).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// shutdown tests
// ---------------------------------------------------------------------------

describe('shutdown', () => {
  it('sets shuttingDown and clears pending timers', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub('### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n');
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Trigger pending phase
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.phase).toBe('pending');

    // Shutdown before the timer fires
    await runner.shutdown();

    // After shutdown, run timers — no second session should be created
    await vi.runAllTimersAsync();
    expect(mgr.createSessionCalls).toHaveLength(1);
  });

  it('awaits in-flight continuations before returning', async () => {
    const mgr = makeSessionMgr();
    let resolveFetch!: (value: string) => void;
    const github = makeGitHub();

    vi.spyOn(github, 'getFileContents').mockImplementation(
      async (_owner, _name, _path, _ref) => new Promise<string>((resolve) => {
        resolveFetch = resolve;
      })
    );

    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };

    // startRun calls getFileContents too — resolve that immediately
    let initialResolved = false;
    const startPromise = runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    if (resolveFetch) {
      resolveFetch('### 1.\n- [ ] Task A\n');
      initialResolved = true;
    }
    await startPromise;

    // Trigger continuation
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync(); // fires the setTimeout(0), starts _continueRun

    // _continueRun is now awaiting getFileContents — shutdown should wait for it
    let shutdownDone = false;
    const shutdownPromise = runner.shutdown().then(() => { shutdownDone = true; });

    // Not yet done (fetch is pending)
    await Promise.resolve();
    expect(shutdownDone).toBe(false);

    // Resolve the fetch — the continuation should complete and shutdown should resolve
    resolveFetch('### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n');
    await shutdownPromise;
    expect(shutdownDone).toBe(true);
  });

  it('beginShutdown clears a pending timer synchronously (task 10.1, Requirement 8.4)', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub('### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n');
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    expect(runner.getRunState('myorg/myrepo')!.phase).toBe('pending');

    // Synchronous: nothing is awaited, the pending continuation is cancelled now.
    runner.beginShutdown();

    await vi.runAllTimersAsync();
    expect(mgr.createSessionCalls).toHaveLength(1);
  });

  it('beginShutdown stops a fetch-phase run whose ROADMAP fetch returns afterwards (task 10.1, Requirement 8.4)', async () => {
    const mgr = makeSessionMgr();
    const github = makeGitHub();
    let fetchCalls = 0;
    let resolveFetch: (value: string) => void = () => {};
    vi.spyOn(github, 'getFileContents').mockImplementation(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return '### 1.\n- [ ] Task A\n';
      return new Promise<string>((resolve) => {
        resolveFetch = resolve;
      });
    });
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    expect(mgr.createSessionCalls).toHaveLength(1);

    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'merged');
    await vi.runAllTimersAsync(); // continuation starts and awaits the ROADMAP fetch
    expect(runner.getRunState('myorg/myrepo')!.phase).toBe('fetching');

    // beginShutdown alone (no shutdown()) must stop the continuation once the fetch returns.
    runner.beginShutdown();
    resolveFetch('### 2.\n- [ ] Task B\n');
    await vi.runAllTimersAsync();

    expect(mgr.createSessionCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Timeout retry with backoff (P2.67a)
// ---------------------------------------------------------------------------

const MIN = 60_000;
const REPO_KEY = 'myorg/myrepo';

describe('retryDelayMs', () => {
  it('maps consecutive failures to the 5/15/45 minute backoff schedule', () => {
    expect(retryDelayMs(1)).toBe(5 * MIN);
    expect(retryDelayMs(2)).toBe(15 * MIN);
    expect(retryDelayMs(3)).toBe(45 * MIN);
  });

  it('clamps to the last slot beyond the schedule and to the first slot below it', () => {
    expect(retryDelayMs(4)).toBe(45 * MIN);
    expect(retryDelayMs(0)).toBe(5 * MIN);
  });

  it('uses a caller-supplied schedule', () => {
    expect(retryDelayMs(2, [10, 20])).toBe(20);
  });
});

describe('timeout retry', () => {
  async function startedRunner(opts: { notify?: ReturnType<typeof vi.fn>; github?: GitHubClient } = {}) {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: opts.github ?? makeGitHub(),
      log: makeLogger(),
      ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
    });
    const entry = { ...CRON_ENTRY, promptFile };
    await runner.startRun(entry, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    return { mgr, runner };
  }

  it('schedules a retry on the same item after the first 5-minute slot', async () => {
    const { mgr, runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_inactivity');

    const pending = runner.getRunState(REPO_KEY);
    expect(pending!.status).toBe('running');
    expect(pending!.phase).toBe('pending');
    expect(pending!.consecutive_failures).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(mgr.createSessionCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(runner.getRunState(REPO_KEY)!.current_session_id).toBe('sess-2');
  });

  it('retries past the ROADMAP no-progress check (the timed-out session never ticked its item)', async () => {
    // Unchecked count is unchanged across the timeout; a non-retry continuation would stop with no_progress.
    const { mgr, runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_max_lifetime');
    await vi.advanceTimersByTimeAsync(5 * MIN);

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('running');
    expect(state!.stop_reason).toBeUndefined();
    expect(mgr.createSessionCalls).toHaveLength(2);
  });

  it('resets consecutive_failures on merge and does not count items_completed on retries', async () => {
    const { runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_inactivity');
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runner.getRunState(REPO_KEY)!.items_completed).toBe(0);

    runner.notifySessionEnded('sess-2', REPO_KEY, 'merged');
    const state = runner.getRunState(REPO_KEY);
    expect(state!.consecutive_failures).toBe(0);
    expect(state!.items_completed).toBe(1);
  });

  it('stops with repeated_failure on the third consecutive timeout and notifies once', async () => {
    const notify = vi.fn();
    const { mgr, runner } = await startedRunner({ notify });

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_inactivity');
    await vi.advanceTimersByTimeAsync(5 * MIN);
    runner.notifySessionEnded('sess-2', REPO_KEY, 'timeout_inactivity');
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(mgr.createSessionCalls).toHaveLength(3);

    runner.notifySessionEnded('sess-3', REPO_KEY, 'timeout_inactivity');

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('repeated_failure');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(REPO_KEY, 'repeated_failure', 'sess-3');

    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(mgr.createSessionCalls).toHaveLength(3);
  });

  it('does not call notify for an item_failed stop', async () => {
    const notify = vi.fn();
    const { runner } = await startedRunner({ notify });

    runner.notifySessionEnded('sess-1', REPO_KEY, 'terminated_cli');

    expect(runner.getRunState(REPO_KEY)!.stop_reason).toBe('item_failed');
    expect(notify).not.toHaveBeenCalled();
  });

  it('stops with operator_request when a stop is requested during the backoff wait', async () => {
    const { mgr, runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_inactivity');
    runner.requestStop(REPO_KEY);

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('operator_request');

    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(mgr.createSessionCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// P2.67b: current config and run trigger
// ---------------------------------------------------------------------------

describe('P2.67b: run trigger and current config', () => {
  const REPO_CFG = { owner: 'myorg', name: 'myrepo', baseBranch: 'development' };

  it('records the start trigger on the run DTO and in the run-started log', async () => {
    const log = makeLogger();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: makeSessionMgr() as unknown as SessionManager,
      github: makeGitHub(),
      log,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, REPO_CFG, 'cli');

    expect(runner.listRuns()[0]!.trigger).toBe('cli');
    expect(log.info).toHaveBeenCalledWith('Continuous run started', expect.objectContaining({ trigger: 'cli' }));
  });

  it('logs retry on a backoff spawn while the run keeps its cron origin', async () => {
    const log = makeLogger();
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(),
      log,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, REPO_CFG, 'cron');

    runner.notifySessionEnded('sess-1', REPO_KEY, 'timeout_inactivity');
    await vi.advanceTimersByTimeAsync(5 * MIN);

    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(log.info).toHaveBeenCalledWith('Continuous runner: next session started', expect.objectContaining({ trigger: 'retry' }));
    expect(runner.listRuns()[0]!.trigger).toBe('cron');
  });

  it('reads the repo config at call time so a hot reload reaches the next spawn', async () => {
    let current = makeConfig();
    const github = makeGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n');
    const runner = createContinuousRunner({
      getConfig: () => current,
      sessionFiles: makeSessionFilesStub(),
      sessionMgr: makeSessionMgr() as unknown as SessionManager,
      github,
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, REPO_CFG, 'cron');

    current = makeConfig({ baseBranch: 'main', roadmapPath: 'docs/ROADMAP.md' });
    runner.notifySessionEnded('sess-1', REPO_KEY, 'merged');
    await vi.runAllTimersAsync();

    expect(github.getFileContents).toHaveBeenCalledWith('myorg', 'myrepo', 'docs/ROADMAP.md', 'main');
  });
});

// ---------------------------------------------------------------------------
// Held items (papercuts W2 task 14.1, design C14)
// ---------------------------------------------------------------------------

const HELD_ROADMAP = '### 151a. First\n- [ ] Task A\n### 151b. Second\n- [ ] Task B\n';
const ONE_ITEM_ROADMAP = '### 151a. First\n- [ ] Task A\n';

/** A blocked session on `repo`. With `item` it holds that item; without, it is a run-wide hold. */
function blockedSession(sessionId: string, createdAt: number, item?: string): SessionMeta {
  const meta: SessionMeta = {
    session_id: sessionId,
    original_prompt: '',
    repo: 'myorg/myrepo',
    status: BLOCKED_STATUS,
    created_at: createdAt,
    completed_at: createdAt,
    prs: [],
    blocked: item === undefined ? {} : { item },
  };
  if (item !== undefined) meta.item = item;
  return meta;
}

describe('held items', () => {
  it('testRunnerSkipsHeldItemAndListsSkipList: picks the next open item and lists the held one', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub([blockedSession('151a-old', 100, '151a')]),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(1);
    expect(mgr.createSessionCalls[0]!.item).toBe('151b');
    expect(mgr.createSessionCalls[0]!.prompt).toContain('Held items (skip these): 151a.');
  });

  it('testStartRunStopsAllHeld: every open item held stops the run with all_held', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub([blockedSession('151a-old', 100, '151a')]),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(ONE_ITEM_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(0);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('all_held');
  });

  it('testStartRunStopsRunHeld: a run-wide hold stops the run with run_held before any pick', async () => {
    const mgr = makeSessionMgr();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub([blockedSession('run-wide', 100)]),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    expect(mgr.createSessionCalls).toHaveLength(0);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('run_held');
  });

  it('testRunnerStopsAllHeld: a continuation that finds every open item held stops with all_held', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(ONE_ITEM_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    expect(mgr.createSessionCalls).toHaveLength(1);

    // 151a is blocked on disk while the run waits; a timeout end takes the retry path, which skips the no-progress check
    sessions.push(blockedSession('151a-blocked', 200, '151a'));
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'timeout_inactivity');
    await vi.runAllTimersAsync();

    expect(mgr.createSessionCalls).toHaveLength(1);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.stop_reason).toBe('all_held');
  });

  it('testRunnerStopsRunHeld: a continuation that finds a run-wide hold stops with run_held', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    expect(mgr.createSessionCalls).toHaveLength(1);

    sessions.push(blockedSession('run-wide', 200));
    runner.notifySessionEnded('sess-1', 'myorg/myrepo', 'timeout_inactivity');
    await vi.runAllTimersAsync();

    expect(mgr.createSessionCalls).toHaveLength(1);
    const state = runner.getRunState('myorg/myrepo');
    expect(state!.stop_reason).toBe('run_held');
  });
});

// ---------------------------------------------------------------------------
// Papercuts W2 task 15.1: blocked end in the runner (design C14)
// ---------------------------------------------------------------------------

const THREE_ITEM_ROADMAP = '### 151a. First\n- [ ] Task A\n### 151b. Second\n- [ ] Task B\n### 151c. Third\n- [ ] Task C\n';

/** A blocked session on `repo` that was released by `unhold` at `releasedAt`. */
function releasedBlockedSession(sessionId: string, createdAt: number, item: string, releasedAt: number): SessionMeta {
  const meta = blockedSession(sessionId, createdAt, item);
  meta.blocked = { item, released_at: releasedAt };
  return meta;
}

/** A session on `repo` that ended by inactivity timeout (not blocked) and named `item`. */
function timedOutSession(sessionId: string, createdAt: number, item: string): SessionMeta {
  return {
    session_id: sessionId,
    original_prompt: '',
    repo: 'myorg/myrepo',
    status: 'abandoned',
    created_at: createdAt,
    completed_at: createdAt,
    prs: [],
    item,
    termination_reason: 'timeout_inactivity',
  };
}

describe('blocked end in the runner', () => {
  it('testBlockedEndContinuesWithoutNoProgressCheck: a blocked end starts the next item with the ROADMAP unchanged', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const log = makeLogger();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');
    expect(mgr.createSessionCalls[0]!.item).toBe('151a');

    // 151a is blocked on disk; both items are still unchecked, so a no-progress check would stop the run
    sessions.push(blockedSession('sess-1', 200, '151a'));
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('running');
    expect(state!.stop_reason).toBeUndefined();
    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(mgr.createSessionCalls[1]!.item).toBe('151b');
    expect(mgr.createSessionCalls[1]!.prompt).toContain('Held items (skip these): 151a.');
    // The blocked end skips the no-progress check without marking the spawn as a retry
    expect(log.info).toHaveBeenCalledWith('Continuous runner: next session started', expect.objectContaining({ trigger: 'cron' }));
  });

  it('testBlockedEndStopsRepeatBlocked: an item released by unhold and blocked again stops with repeat_blocked', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const notify = vi.fn();
    const log = makeLogger();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log,
      notify,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // Earlier 151a blocked and released by unhold; the run picked 151a again (sess-1) and it blocked again
    sessions.push(releasedBlockedSession('151a-old', 100, '151a', 150));
    sessions.push(blockedSession('sess-1', 200, '151a'));
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('repeat_blocked');
    expect(state!.consecutive_failures).toBe(0);
    expect(mgr.createSessionCalls).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith('Continuous run stopped', expect.objectContaining({ stop_reason: 'repeat_blocked' }));
  });

  it('testBlockedEndAfterOtherEndDoesNotStopRepeatBlocked: a timed-out session between the release and the new block prevents repeat_blocked', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    sessions.push(releasedBlockedSession('151a-old', 100, '151a', 150));
    sessions.push(timedOutSession('151a-mid', 180, '151a'));
    sessions.push(blockedSession('sess-1', 200, '151a'));
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.stop_reason).toBeUndefined();
    expect(state!.consecutive_failures).toBe(1);
    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(mgr.createSessionCalls[1]!.item).toBe('151b');
  });

  it('testBlockedEndsCountTowardRepeatedFailure: the third blocked end stops with repeated_failure and notifies once', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const notify = vi.fn();
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(THREE_ITEM_ROADMAP),
      log: makeLogger(),
      notify,
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    sessions.push(blockedSession('sess-1', 200, '151a'));
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();
    expect(mgr.createSessionCalls[1]!.item).toBe('151b');

    sessions.push(blockedSession('sess-2', 300, '151b'));
    runner.notifySessionEnded('sess-2', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();
    expect(mgr.createSessionCalls[2]!.item).toBe('151c');

    sessions.push(blockedSession('sess-3', 400, '151c'));
    runner.notifySessionEnded('sess-3', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('repeated_failure');
    expect(state!.consecutive_failures).toBe(3);
    expect(mgr.createSessionCalls).toHaveLength(3);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(REPO_KEY, 'repeated_failure', 'sess-3');
  });

  it('testBlockedEndWithoutItemDoesNotMatchRepeat: a run-wide blocked end is not a repeat and the next continuation stops run_held', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [releasedBlockedSession('151a-old', 100, '151a', 150)];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    sessions.push(blockedSession('sess-1', 200));
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);

    const pending = runner.getRunState(REPO_KEY);
    expect(pending!.status).toBe('running');
    expect(pending!.consecutive_failures).toBe(1);

    await vi.runAllTimersAsync();
    expect(runner.getRunState(REPO_KEY)!.stop_reason).toBe('run_held');
    expect(mgr.createSessionCalls).toHaveLength(1);
  });

  it('testBlockedEndReadFailureCountsAsNoItem: an unreadable blocked session is not a repeat and still continues', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    // sess-1 is not in the session files, so readMeta throws and the item is unknown
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.stop_reason).toBeUndefined();
    expect(state!.consecutive_failures).toBe(1);
    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(mgr.createSessionCalls[1]!.item).toBe('151a');
  });

  it('testBlockedEndStopsWhenStopRequested: a stop requested while the session ran stops with operator_request', async () => {
    const mgr = makeSessionMgr();
    const sessions: SessionMeta[] = [];
    const runner = createContinuousRunner({
      getConfig: () => makeConfig(),
      sessionFiles: makeSessionFilesStub(sessions),
      sessionMgr: mgr as unknown as SessionManager,
      github: makeGitHub(HELD_ROADMAP),
      log: makeLogger(),
    });
    await runner.startRun({ ...CRON_ENTRY, promptFile }, { owner: 'myorg', name: 'myrepo', baseBranch: 'development' }, 'cron');

    sessions.push(blockedSession('sess-1', 200, '151a'));
    runner.requestStop(REPO_KEY);
    runner.notifySessionEnded('sess-1', REPO_KEY, BLOCKED_STATUS);
    await vi.runAllTimersAsync();

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('operator_request');
    expect(mgr.createSessionCalls).toHaveLength(1);
  });
});

