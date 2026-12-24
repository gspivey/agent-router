/**
 * Papercuts W1 task 8.1 (Requirement 1.10): a turn-end close, whose termination
 * reason is `ended_without_report: <detail>`, is retried by the continuous runner
 * like a timeout end, because RETRYABLE_TERMINATIONS is an exact-match set and the
 * runner matches this one by prefix.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContinuousRunner, isRetryableTermination } from '../../src/continuous-runner.js';
import type { ContinuousRunner } from '../../src/continuous-runner.js';
import type { SessionManager, SessionHandle } from '../../src/session-mgr.js';
import type { GitHubClient } from '../../src/github.js';
import type { Logger } from '../../src/log.js';
import type { AgentRouterConfig } from '../../src/config.js';
import { makeSessionFilesStub } from './support/session-files-stub.js';

const MIN = 60_000;
const REPO_KEY = 'myorg/myrepo';
const ROADMAP = '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n';

let tmpDir: string;
let promptFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-retryable-test-'));
  promptFile = path.join(tmpDir, 'prompt.md');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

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

function makeGitHub(): GitHubClient {
  return {
    getPullState: vi.fn().mockRejectedValue(new Error('not used')),
    mergePullRequest: vi.fn().mockRejectedValue(new Error('not used')),
    getCheckRunsForRef: vi.fn().mockResolvedValue([]),
    getFileContents: vi.fn().mockResolvedValue(ROADMAP),
  } as unknown as GitHubClient;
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

function makeConfig(): AgentRouterConfig {
  const repo = { owner: 'myorg', name: 'myrepo', continuous: true, baseBranch: 'development' };
  return { minFreeDiskGb: 0, repos: [repo] } as unknown as AgentRouterConfig;
}

async function startedRunner(): Promise<{ mgr: ReturnType<typeof makeSessionMgr>; runner: ContinuousRunner }> {
  const mgr = makeSessionMgr();
  const runner = createContinuousRunner({
    getConfig: () => makeConfig(),
    sessionFiles: makeSessionFilesStub(),
    sessionMgr: mgr,
    github: makeGitHub(),
    log: makeLogger(),
  });
  await runner.startRun(
    { name: 'nightly', schedule: '0 2 * * *', repo: REPO_KEY, promptFile },
    { owner: 'myorg', name: 'myrepo', baseBranch: 'development' },
    'cron',
  );
  return { mgr, runner };
}

describe('turn-end closes are retryable in the continuous runner (papercuts W1 task 8.1, Requirement 1.10)', () => {
  it('testEndedWithoutReportIsRetryable', async () => {
    const { mgr, runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'ended_without_report: Task complete');

    const pending = runner.getRunState(REPO_KEY);
    expect(pending!.status).toBe('running');
    expect(pending!.phase).toBe('pending');
    expect(pending!.consecutive_failures).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(mgr.createSessionCalls).toHaveLength(2);
    expect(runner.getRunState(REPO_KEY)!.current_session_id).toBe('sess-2');
  });

  it('testUnknownReasonStillStopsRun', async () => {
    const { mgr, runner } = await startedRunner();

    runner.notifySessionEnded('sess-1', REPO_KEY, 'some_unknown_reason');

    const state = runner.getRunState(REPO_KEY);
    expect(state!.status).toBe('stopped');
    expect(state!.stop_reason).toBe('item_failed');
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(mgr.createSessionCalls).toHaveLength(1);
  });

  it('classifies the timeout reasons, the turn-end prefix and nothing else as retryable', () => {
    expect(isRetryableTermination('timeout_inactivity')).toBe(true);
    expect(isRetryableTermination('timeout_max_lifetime')).toBe(true);
    expect(isRetryableTermination('ended_without_report')).toBe(true);
    expect(isRetryableTermination('ended_without_report: Task complete')).toBe(true);
    expect(isRetryableTermination('merged')).toBe(false);
    expect(isRetryableTermination('some_unknown_reason')).toBe(false);
  });
});
