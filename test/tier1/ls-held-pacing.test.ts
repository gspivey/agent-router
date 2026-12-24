/**
 * Tier 1 tests: a held continuous run in `listRuns` and in `agent-router ls` (papercuts W4, task 8.2).
 *
 * Imports `src/ls-format.ts` rather than `bin/agent-router.ts`, because the CLI calls `main()` on import.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContinuousRunner } from '../../src/continuous-runner.js';
import type { ContinuousRunner } from '../../src/continuous-runner.js';
import { formatContinuousRunLine, type ContinuousRunLine } from '../../src/ls-format.js';
import type { SessionManager, SessionHandle } from '../../src/session-mgr.js';
import type { GitHubClient } from '../../src/github.js';
import type { Logger } from '../../src/log.js';
import type { AgentRouterConfig } from '../../src/config.js';
import { makeSessionFilesStub } from './support/session-files-stub.js';

const REPO_KEY = 'myorg/myrepo';

function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;
}

function makeGitHub(): GitHubClient {
  return {
    getPullState: vi.fn().mockRejectedValue(new Error('not used')),
    mergePullRequest: vi.fn().mockRejectedValue(new Error('not used')),
    getCheckRunsForRef: vi.fn().mockResolvedValue([]),
    getFileContents: vi.fn().mockResolvedValue('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'),
  };
}

function makeSessionMgr(): SessionManager {
  let n = 0;
  return {
    async createSession(): Promise<SessionHandle> {
      n++;
      return { sessionId: `sess-${n}` } as SessionHandle;
    },
    hasActiveSessionForRepo: vi.fn().mockReturnValue(false),
  } as unknown as SessionManager;
}

function makeConfig(pacingFilePath?: string): AgentRouterConfig {
  const config: Record<string, unknown> = {
    minFreeDiskGb: 0,
    repos: [{ owner: 'myorg', name: 'myrepo', continuous: true, baseBranch: 'development' }],
  };
  if (pacingFilePath !== undefined) {
    config['pacing'] = { pacingFilePath, pauseAt5h: 0.9, pauseAt7d: 0.9 };
  }
  return config as unknown as AgentRouterConfig;
}

let tmpDir: string;
let promptFile: string;
let pacingPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-held-pacing-test-'));
  promptFile = path.join(tmpDir, 'prompt.md');
  pacingPath = path.join(tmpDir, 'pacing.json');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function runnerWith(config: AgentRouterConfig): ContinuousRunner {
  return createContinuousRunner({
    getConfig: () => config,
    sessionFiles: makeSessionFilesStub(),
    sessionMgr: makeSessionMgr(),
    github: makeGitHub(),
    log: makeLogger(),
  });
}

async function startCron(runner: ContinuousRunner): Promise<void> {
  await runner.startRun(
    { name: 'nightly', schedule: '0 2 * * *', repo: REPO_KEY, promptFile },
    { owner: 'myorg', name: 'myrepo', baseBranch: 'development' },
    'cron',
  );
}

const BASE_LINE: ContinuousRunLine = {
  repo: REPO_KEY,
  status: 'running',
  items_completed: 2,
  current_session_id: null,
  started_at: 1_700_000_000,
};

describe('formatContinuousRunLine', () => {
  it('a held run prints RUNNING and held_pacing in the stop-reason column', () => {
    const line = formatContinuousRunLine({ ...BASE_LINE, phase: 'held_pacing' });
    expect(line).toContain('RUNNING');
    expect(line).toContain('held_pacing');
  });

  it('an ordinary running run has no held_pacing', () => {
    const line = formatContinuousRunLine(BASE_LINE);
    expect(line).toContain('RUNNING');
    expect(line).not.toContain('held_pacing');
  });

  it('a stopped run keeps its stop_reason and shows no held_pacing', () => {
    const line = formatContinuousRunLine({
      ...BASE_LINE,
      status: 'stopped',
      stop_reason: 'operator_request',
      stopped_at: 1_700_000_600,
    });
    expect(line).toContain('STOPPED');
    expect(line).toContain('operator_request');
    expect(line).not.toContain('held_pacing');
  });

  it('a stop_reason wins over a held phase in the stop-reason column', () => {
    const line = formatContinuousRunLine({
      ...BASE_LINE,
      status: 'stopped',
      phase: 'held_pacing',
      stop_reason: 'operator_request',
      stopped_at: 1_700_000_600,
    });
    expect(line).toContain('operator_request');
    expect(line).not.toContain('held_pacing');
  });
});

describe('listRuns phase for a held run', () => {
  it('a running run held by the pacing gate reports phase held_pacing', async () => {
    fs.writeFileSync(pacingPath, JSON.stringify({ t: Math.floor(Date.now() / 1000), pct_5h: 0.95, pct_7d: 0.1 }));
    const runner = runnerWith(makeConfig(pacingPath));
    await startCron(runner);

    const dto = runner.listRuns();
    expect(dto).toHaveLength(1);
    expect(dto[0]!.status).toBe('running');
    expect(dto[0]!.phase).toBe('held_pacing');
  });

  it('an ordinary running run has no phase', async () => {
    const runner = runnerWith(makeConfig());
    await startCron(runner);

    expect(runner.listRuns()[0]!.phase).toBeUndefined();
  });

  it('a run stopped while held has no phase, since its status is stopped', async () => {
    fs.writeFileSync(pacingPath, JSON.stringify({ t: Math.floor(Date.now() / 1000), pct_5h: 0.95, pct_7d: 0.1 }));
    const runner = runnerWith(makeConfig(pacingPath));
    await startCron(runner);

    runner.requestStop(REPO_KEY);

    const dto = runner.listRuns()[0]!;
    expect(dto.status).toBe('stopped');
    expect(dto.stop_reason).toBe('operator_request');
    expect(dto.phase).toBeUndefined();
  });
});
