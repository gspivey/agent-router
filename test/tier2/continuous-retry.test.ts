/**
 * Tier 2 tests: continuous-run retry after a timed-out session (P2.67a).
 *
 * A continuous run whose session idles past the inactivity timeout is retried on
 * the same ROADMAP item after the backoff, with no CLI input. The backoff is
 * shortened via `retryBackoffMs` and the inactivity timeout is ~1.2 s.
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

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager | undefined;
let runner: ContinuousRunner | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-retry-tier2-'));
  fs.writeFileSync(path.join(rootDir, 'prompt.md'), 'Advance the ROADMAP by one item.');
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
});

afterEach(async () => {
  // Runner first: its shutdown stops any pending retry before the manager goes away.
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
    // Unchanged across the timeout: the retry must not trip the no-progress check.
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

describe('P2.67a: continuous run retries a timed-out session', () => {
  it('spawns a second session on the same item after the backoff, with no CLI input', async () => {
    await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
    const github = staticRoadmapGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n');

    // Forward reference so the session-end hook can reach the runner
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

    const config = {
      minFreeDiskGb: 0,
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

    // The first session idles out; the runner retries after the 200 ms backoff.
    await waitUntil(() => {
      const id = runner!.getRunState(REPO)?.current_session_id;
      return typeof id === 'string' && id !== s1;
    }, 15_000);

    const s1Meta = sf.readMeta(s1) as SessionMeta;
    expect(s1Meta.status).toBe('failed');
    expect(s1Meta.termination_reason).toBe('timeout_inactivity');

    const state = runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.stop_reason).toBeUndefined();
    expect(state.consecutive_failures).toBe(1);
    expect(state.items_completed).toBe(0);
  }, 30_000);
});
