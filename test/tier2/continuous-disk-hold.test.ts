/**
 * Tier 2 tests: a continuing run held on a low disk (continuous-mode-papercuts-w3 task 2.1).
 *
 * The first session idles out; the retry continuation then finds the agent-runs disk below
 * `minFreeDiskGb`. The threshold is set far above any real disk, so the hold is deterministic on
 * every host. The run must hold in phase `disk_low` and create no second session.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { createContinuousRunner, type ContinuousRunner } from '../../src/continuous-runner.js';
import type { AgentRouterConfig, CronConfig, RepoConfig } from '../../src/config.js';
import type { GitHubClient, PullState } from '../../src/github.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SINGLE_UPDATE_THEN_SILENT = path.resolve(__dirname, '../scenarios/single-update-then-silent.json');

const OWNER = 'myorg';
const REPO_NAME = 'myrepo';
const REPO = `${OWNER}/${REPO_NAME}`;

/** Far above any real disk: the gate always finds the free space below it. */
const UNREACHABLE_MIN_FREE_GB = 1_000_000_000;

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager | undefined;
let runner: ContinuousRunner | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-disk-tier2-'));
  fs.writeFileSync(path.join(rootDir, 'prompt.md'), 'Advance the ROADMAP by one item.');
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
});

afterEach(async () => {
  if (runner) await runner.shutdown();
  if (mgr) await mgr.shutdown();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
  runner = undefined;
  mgr = undefined;
});

function staticRoadmapGitHub(roadmap: string): GitHubClient {
  return {
    async getPullState(): Promise<PullState> {
      return { number: 1, state: 'closed', merged: true, mergeCommitSha: 'abc', headSha: null };
    },
    async mergePullRequest(): Promise<{ sha: string; merged: true; message: string }> {
      throw new Error('not used');
    },
    async getCheckRunsForRef(): Promise<never[]> {
      return [];
    },
    async getFileContents(): Promise<string> {
      return roadmap;
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs: number, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('papercuts W3 2.1: a continuing run is held on a low disk', () => {
  it('holds in phase disk_low on the retry continuation and spawns no second session', async () => {
    await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
    const github = staticRoadmapGitHub('### 1.\n- [ ] Complete\n### 2.\n- [ ] Complete\n');

    let runnerRef: ContinuousRunner | undefined;
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      acpSpawner: (sessionId: string) => {
        const cfg = kiro.spawnConfig();
        return spawnACPClient(cfg.command, cfg.args, {
          ...cfg.env,
          AGENT_ROUTER_SESSION_ID: sessionId,
        });
      },
      log,
      github,
      sessionTimeout: {
        inactivityMinutes: 1.2 / 60, // ~1.2 s of silence ends the session
        maxLifetimeMinutes: 60,
        gracePeriodAfterMergeSeconds: 60,
      },
      onSessionEnded: (sessionId, repo, reason) => {
        runnerRef?.notifySessionEnded(sessionId, repo, reason);
      },
    });

    // The check starts off so the first startRun spawns; the threshold is raised below, before
    // the retry continuation runs.
    const config = {
      minFreeDiskGb: 0,
      reaper: { agentRunsDir: rootDir },
      repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
    } as unknown as AgentRouterConfig;

    runner = createContinuousRunner({
      getConfig: () => config,
      sessionFiles: sf,
      sessionMgr: mgr,
      github,
      log,
      retryBackoffMs: [200],
    });
    runnerRef = runner;

    const repoConfig: RepoConfig = { owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' };
    const cronEntry: CronConfig = {
      name: 'nightly',
      schedule: '0 2 * * *',
      repo: REPO,
      promptFile: path.join(rootDir, 'prompt.md'),
    };

    await runner.startRun(cronEntry, repoConfig, 'cron');
    const s1 = runner.getRunState(REPO)!.current_session_id!;
    expect(s1).toBeTruthy();
    config.minFreeDiskGb = UNREACHABLE_MIN_FREE_GB;

    // The first session idles out; the 200 ms retry continuation finds the disk low and holds.
    await waitUntil(() => runner!.getRunState(REPO)?.phase === 'disk_low', 15_000);

    const s1Meta = sf.readMeta(s1) as SessionMeta;
    expect(s1Meta.status).toBe('failed');
    expect(s1Meta.termination_reason).toBe('timeout_inactivity');

    const state = runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.current_session_id).toBeNull();
    expect(state.disk_low_seen).toBe(true);
    expect(sf.listSessions()).toHaveLength(1);
    expect(runner.listRuns()[0]!.phase).toBe('disk_low');
  }, 30_000);

  it('startRun on a low disk creates no session and holds the run in disk_low', async () => {
    const github = staticRoadmapGitHub('### 1.\n- [ ] Complete\n### 2.\n- [ ] Complete\n');
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      acpSpawner: (sessionId: string) => {
        const cfg = kiro.spawnConfig();
        return spawnACPClient(cfg.command, cfg.args, {
          ...cfg.env,
          AGENT_ROUTER_SESSION_ID: sessionId,
        });
      },
      log,
      github,
      sessionTimeout: {
        inactivityMinutes: 60,
        maxLifetimeMinutes: 60,
        gracePeriodAfterMergeSeconds: 60,
      },
    });

    const config = {
      minFreeDiskGb: UNREACHABLE_MIN_FREE_GB,
      reaper: { agentRunsDir: rootDir },
      repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
    } as unknown as AgentRouterConfig;

    runner = createContinuousRunner({
      getConfig: () => config,
      sessionFiles: sf,
      sessionMgr: mgr,
      github,
      log,
    });

    const repoConfig: RepoConfig = { owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' };
    const cronEntry: CronConfig = {
      name: 'nightly',
      schedule: '0 2 * * *',
      repo: REPO,
      promptFile: path.join(rootDir, 'prompt.md'),
    };

    await runner.startRun(cronEntry, repoConfig, 'cron');

    const state = runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.phase).toBe('disk_low');
    expect(state.current_session_id).toBeNull();
    expect(state.disk_low_seen).toBe(true);
    expect(sf.listSessions()).toHaveLength(0);
    expect(runner.listRuns()[0]!.phase).toBe('disk_low');
  }, 15_000);
});
