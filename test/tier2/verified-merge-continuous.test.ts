/**
 * Tier 2 test: a verifier-confirmed merge hands off to the continuous runner
 * (ROADMAP 148, BACKLOG P2.66).
 *
 * Scenario: session S1 runs under a continuous run. Its PR merges, and the agent's
 * turn ends without calling complete_session. The verify that runs at turn end
 * sees the merge, completes S1 through the verifier callback, and the grace period
 * expires. The runner then starts S2 without any CLI or complete_session call.
 *
 * Uses the in-process session manager with real SQLite, the real verifier, the
 * fake Kiro backend, and a fake GitHub. Grace period is 1 second.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { createContinuousRunner, type ContinuousRunner } from '../../src/continuous-runner.js';
import { createVerifier, type VerifySessionFn } from '../../src/verify-session.js';
import type { AgentRouterConfig, CronConfig, RepoConfig } from '../../src/config.js';
import type { GitHubClient, PullState } from '../../src/github.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SIMPLE_ECHO_SCENARIO = path.resolve(__dirname, '../scenarios/simple-echo.json');

const GRACE_PERIOD_S = 1;
const OWNER = 'myorg';
const REPO_NAME = 'myrepo';
const REPO = `${OWNER}/${REPO_NAME}`;

const REPO_CONFIG: RepoConfig = {
  owner: OWNER,
  name: REPO_NAME,
  continuous: true,
  baseBranch: 'development',
};

let rootDir: string;
let promptFile: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-merge-tier2-'));
  promptFile = path.join(rootDir, 'prompt.md');
  fs.writeFileSync(promptFile, 'Advance the ROADMAP by one item.');
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
  await kiro.loadScenario(SIMPLE_ECHO_SCENARIO);
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** Every PR reports merged; getFileContents serves the ROADMAP sequence in order. */
function makeFakeGitHub(roadmapSequence: string[]): GitHubClient {
  const queue = [...roadmapSequence];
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
      if (queue.length > 1) return queue.shift()!;
      return queue[0] ?? '';
    },
  };
}

interface Harness {
  mgr: SessionManager;
  runner: ContinuousRunner;
  verify: VerifySessionFn;
}

function buildHarness(github: GitHubClient): Harness {
  let runnerRef: ContinuousRunner | undefined;
  let mgrRef: SessionManager | undefined;

  const verify = createVerifier({
    sessionFiles: sf,
    github,
    log,
    onVerifiedMerged: (id: string) => mgrRef?.handleVerifiedMerged(id),
  });

  const mgr = createSessionManager({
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
    verify,
    sessionTimeout: {
      inactivityMinutes: 5,
      maxLifetimeMinutes: 60,
      gracePeriodAfterMergeSeconds: GRACE_PERIOD_S,
    },
    onSessionEnded: (sessionId, repo, reason) => {
      runnerRef?.notifySessionEnded(sessionId, repo, reason);
    },
  });
  mgrRef = mgr;

  const config = {
    minFreeDiskGb: 0,
    repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
  } as unknown as AgentRouterConfig;

  const runner = createContinuousRunner({ getConfig: () => config, sessionMgr: mgr, sessionFiles: sf, github, log });
  runnerRef = runner;

  return { mgr, runner, verify };
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

const CRON_ENTRY: CronConfig = {
  name: 'nightly',
  schedule: '0 2 * * *',
  repo: REPO,
  promptFile: '',
};

describe('ROADMAP 148: verified merge hands off to the continuous runner', () => {
  it('a merged PR with an idle agent (no complete_session) starts the next session within the grace period', async () => {
    const github = makeFakeGitHub([
      '### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n', // startRun: 2 unchecked
      '### 1.\n- [x] Task A\n### 2.\n- [ ] Task B\n', // after S1: 1 unchecked → progress
      '### 1.\n- [x] Task A\n### 2.\n- [x] Task B\n', // after S2: 0 unchecked → queue_empty
    ]);
    const { mgr, runner, verify } = buildHarness(github);

    try {
      await runner.startRun({ ...CRON_ENTRY, promptFile }, REPO_CONFIG, 'cron');
      await waitUntil(() => typeof runner.getRunState(REPO)?.current_session_id === 'string');
      const s1 = runner.getRunState(REPO)!.current_session_id!;

      // The agent opens and registers its PR, then its turn ends after the merge.
      // No complete_session call: the turn-end verify is the only signal.
      await mgr.registerPR(s1, REPO, 1);
      const verifiedAt = Date.now();
      const result = await verify(s1);
      expect(result).toEqual({ verified: true, termination_reason: 'merged' });

      // S1 completes, its grace period expires, and the runner ticks the item and starts S2.
      await waitUntil(() => runner.getRunState(REPO)?.items_completed === 1, 8_000);
      await waitUntil(() => {
        const id = runner.getRunState(REPO)?.current_session_id;
        return typeof id === 'string' && id !== s1;
      }, 8_000);

      // Grace (1s) plus runner overhead; the bound is generous for slow CI.
      expect(Date.now() - verifiedAt).toBeLessThan(8_000);
      expect(sf.readMeta(s1).termination_reason).toBe('merged');
    } finally {
      await mgr.shutdown();
      await db.shutdown();
    }
  }, 30_000);
});
