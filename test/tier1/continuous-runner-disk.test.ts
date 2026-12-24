/**
 * Tier 1 tests: the disk hold of a continuing run (continuous-mode-papercuts-w3 task 2.1).
 *
 * A run whose free space is below minFreeDiskGb, or cannot be read, creates no session, sets phase
 * `disk_low`, notifies once per hold and re-checks every DISK_RECHECK_INTERVAL_S. Uses an injected
 * statfs, a mutable ROADMAP and vitest fake timers; no network, no real disk.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContinuousRunner } from '../../src/continuous-runner.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { GitHubClient } from '../../src/github.js';
import type { Logger } from '../../src/log.js';
import type { AgentRouterConfig } from '../../src/config.js';
import { makeSessionFilesStub } from './support/session-files-stub.js';

const GIB = 1_073_741_824;
const REPO = 'myorg/myrepo';
const RECHECK_MS = 600_000;

const ROADMAP_0 = '### 1.\n- [ ] Complete\n### 2.\n- [ ] Complete\n### 3.\n- [ ] Complete\n';
const ROADMAP_1 = '### 1.\n- [x] Complete · PR: #1\n### 2.\n- [ ] Complete\n### 3.\n- [ ] Complete\n';
const ROADMAP_2 = '### 1.\n- [x] Complete · PR: #1\n### 2.\n- [x] Complete · PR: #2\n### 3.\n- [ ] Complete\n';

function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;
}

let tmpDir: string;
let promptFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-disk-test-'));
  promptFile = path.join(tmpDir, 'prompt.md');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const CRON_ENTRY = { name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: '' };

function setup(opts: { minFreeDiskGb?: number } = {}) {
  let freeGib = 100;
  let statfsError: Error | undefined;
  let roadmap = ROADMAP_0;
  const createSessionCalls: string[] = [];

  const statfs = vi.fn((_dir: string) => {
    if (statfsError !== undefined) throw statfsError;
    return { bavail: freeGib, bsize: GIB };
  });
  const notifyHold = vi.fn();
  const log = makeLogger();

  const github: GitHubClient = {
    getPullState: vi.fn().mockRejectedValue(new Error('not used')),
    mergePullRequest: vi.fn().mockRejectedValue(new Error('not used')),
    getCheckRunsForRef: vi.fn().mockResolvedValue([]),
    getFileContents: vi.fn().mockImplementation(async () => roadmap),
  };

  const sessionMgr = {
    async createSession(_prompt: string) {
      createSessionCalls.push(`sess-${createSessionCalls.length + 1}`);
      return { sessionId: `sess-${createSessionCalls.length}` } as import('../../src/session-mgr.js').SessionHandle;
    },
    hasActiveSessionForRepo: () => false,
  } as unknown as SessionManager;

  const base = {
    repos: [{ owner: 'myorg', name: 'myrepo', continuous: true, baseBranch: 'development' }],
  };
  const config = (opts.minFreeDiskGb === 0
    ? { ...base, minFreeDiskGb: 0 }
    : { ...base, minFreeDiskGb: 20, reaper: { agentRunsDir: tmpDir } }) as unknown as AgentRouterConfig;

  const runner = createContinuousRunner({
    getConfig: () => config,
    sessionFiles: makeSessionFilesStub(),
    sessionMgr,
    github,
    log,
    statfs,
    notifyHold,
  });

  return {
    runner,
    statfs,
    notifyHold,
    log,
    createSessionCalls,
    setFreeGib: (n: number) => { freeGib = n; },
    setStatfsError: (e: Error | undefined) => { statfsError = e; },
    setRoadmap: (r: string) => { roadmap = r; },
    /** Starts the run on ROADMAP_0 with the disk ok, then returns the first session's id. */
    async start(): Promise<void> {
      await runner.startRun(
        { ...CRON_ENTRY, promptFile },
        { owner: 'myorg', name: 'myrepo', baseBranch: 'development' },
        'cron',
      );
    },
    /** Ends a session as merged, with the ROADMAP already ticked, and lets the continuation run. */
    async endMerged(sessionId: string, roadmapAfter: string): Promise<void> {
      roadmap = roadmapAfter;
      runner.notifySessionEnded(sessionId, REPO, 'merged');
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

describe('disk hold of a continuing run', () => {
  it('testRunnerHoldsOnLowDiskInContinueRun: a low disk at the continuation creates no session and holds', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    const state = h.runner.getRunState(REPO)!;
    expect(h.createSessionCalls).toHaveLength(1);
    expect(state.status).toBe('running');
    expect(state.phase).toBe('disk_low');
    expect(state.disk_low_seen).toBe(true);
    expect(h.notifyHold).toHaveBeenCalledTimes(1);
    expect(h.notifyHold).toHaveBeenCalledWith(REPO, {
      reason: 'disk_low',
      availableGb: 5,
      thresholdGb: 20,
    });
  });

  it('testRunnerHoldsWhenStatfsFails: an unreadable disk holds with the error and a null free space', async () => {
    const h = setup();
    await h.start();
    h.setStatfsError(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    await h.endMerged('sess-1', ROADMAP_1);

    expect(h.runner.getRunState(REPO)!.phase).toBe('disk_low');
    expect(h.createSessionCalls).toHaveLength(1);
    expect(h.notifyHold).toHaveBeenCalledTimes(1);
    expect(h.notifyHold).toHaveBeenCalledWith(REPO, expect.objectContaining({
      availableGb: null,
      error: expect.stringContaining('EACCES'),
    }));
  });

  it('testStillLowDiskReChecksWithoutSecondNotification: a re-check that finds the disk low logs info and sends nothing', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);
    const checksBefore = h.statfs.mock.calls.length;

    await vi.advanceTimersByTimeAsync(RECHECK_MS);

    expect(h.statfs.mock.calls.length).toBeGreaterThan(checksBefore);
    expect(h.runner.getRunState(REPO)!.phase).toBe('disk_low');
    expect(h.createSessionCalls).toHaveLength(1);
    expect(h.notifyHold).toHaveBeenCalledTimes(1);
    expect(h.log.info).toHaveBeenCalledWith(
      'Continuous runner: spawn still held, disk low or unreadable',
      expect.anything(),
    );
  });

  it('testLowDiskAfterRecoveryNotifiesAgain: a new hold after a successful spawn sends a new notification', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);
    expect(h.notifyHold).toHaveBeenCalledTimes(1);

    // Recovery: the re-check passes and the item-2 session starts
    h.setFreeGib(100);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(h.createSessionCalls).toHaveLength(2);
    expect(h.runner.getRunState(REPO)!.disk_low_seen).toBe(false);

    // The disk drops again before the next continuation
    h.setFreeGib(5);
    await h.endMerged('sess-2', ROADMAP_2);
    expect(h.runner.getRunState(REPO)!.phase).toBe('disk_low');
    expect(h.notifyHold).toHaveBeenCalledTimes(2);
  });

  it('testRecheckResumesWithoutNoProgress: a passed re-check spawns the session and the run does not stop', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    h.setFreeGib(100);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);

    const state = h.runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.current_session_id).toBe('sess-2');
    expect(h.createSessionCalls).toHaveLength(2);
  });

  it('testResumedSpawnLogsDiskHold: the spawn after a hold carries resumed_from_disk_hold and the retry trigger', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    h.setFreeGib(100);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);

    expect(h.log.info).toHaveBeenCalledWith(
      'Continuous runner: next session started',
      expect.objectContaining({ session_id: 'sess-2', trigger: 'retry', resumed_from_disk_hold: true }),
    );
  });

  it('testRequestStopWhileHeldStopsAtOnce: an operator stop while held clears the re-check and stops the run', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    h.runner.requestStop(REPO);
    const state = h.runner.getRunState(REPO)!;
    expect(state.status).toBe('stopped');
    expect(state.stop_reason).toBe('operator_request');

    const checksBefore = h.statfs.mock.calls.length;
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(h.statfs.mock.calls.length).toBe(checksBefore);
    expect(h.createSessionCalls).toHaveLength(1);
  });

  it('testShutdownClearsHeldTimer: shutdown clears the re-check of a held run', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    const checksBefore = h.statfs.mock.calls.length;
    h.runner.beginShutdown();
    await vi.advanceTimersByTimeAsync(RECHECK_MS);
    expect(h.statfs.mock.calls.length).toBe(checksBefore);
  });

  it('testListRunsPhaseOnlyWhileHeld: listRuns reports disk_low only while the run is held and running', async () => {
    const h = setup();
    await h.start();
    h.setFreeGib(5);
    await h.endMerged('sess-1', ROADMAP_1);

    expect(h.runner.listRuns()[0]!.phase).toBe('disk_low');

    h.runner.requestStop(REPO);
    expect(h.runner.listRuns()[0]!.phase).toBeUndefined();
  });

  it('testStartRunLowDiskCreatesNoSession: a low disk at startRun creates no session and holds the run', async () => {
    const h = setup();
    h.setFreeGib(5);
    await h.start();

    const state = h.runner.getRunState(REPO)!;
    expect(h.createSessionCalls).toHaveLength(0);
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.phase).toBe('disk_low');
    expect(state.current_session_id).toBeNull();
    expect(h.notifyHold).toHaveBeenCalledTimes(1);
    expect(h.runner.listRuns()[0]!.phase).toBe('disk_low');
  });

  it('testRunHeldAtStartRunResumesWithoutNoProgress: the re-check after a hold at startRun spawns and does not stop', async () => {
    const h = setup();
    h.setFreeGib(5);
    await h.start();

    h.setFreeGib(100);
    await vi.advanceTimersByTimeAsync(RECHECK_MS);

    const state = h.runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.current_session_id).toBe('sess-1');
    expect(h.createSessionCalls).toHaveLength(1);
    expect(h.log.info).toHaveBeenCalledWith(
      'Continuous runner: next session started',
      expect.objectContaining({ session_id: 'sess-1', trigger: 'retry', resumed_from_disk_hold: true }),
    );
  });

  it('testGateSkipsReaperConfigWhenDisabled: minFreeDiskGb 0 passes the gate without reading the disk', async () => {
    const h = setup({ minFreeDiskGb: 0 });
    await h.start();
    await h.endMerged('sess-1', ROADMAP_1);

    expect(h.statfs).not.toHaveBeenCalled();
    expect(h.createSessionCalls).toHaveLength(2);
    expect(h.runner.getRunState(REPO)!.phase).toBe('session_active');
    expect(h.notifyHold).not.toHaveBeenCalled();
  });
});
