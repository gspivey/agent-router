/**
 * Tier 2 test: daemon shutdown while a continuous run's session is still starting
 * (papercuts W4, task 10.1, Requirements 8.3, 8.4).
 *
 * Uses the real session manager, the real continuous runner and a real ACP subprocess
 * from the fake Kiro backend. The start is held pending after `initialize()` so the session
 * is still starting when shutdown runs. The shutdown order matches `src/index.ts`:
 * beginShutdown(), abortStartingSessions(), then runner.shutdown().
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
import { spawnACPClient, type ACPClient } from '../../src/acp.js';
import { createContinuousRunner, type ContinuousRunner } from '../../src/continuous-runner.js';
import type { AgentRouterConfig } from '../../src/config.js';
import type { GitHubClient, PullState } from '../../src/github.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SINGLE_UPDATE_THEN_SILENT = path.resolve(__dirname, '../scenarios/single-update-then-silent.json');

const OWNER = 'myorg';
const REPO_NAME = 'myrepo';
const REPO = `${OWNER}/${REPO_NAME}`;
const REPO_CONFIG = { owner: OWNER, name: REPO_NAME, baseBranch: 'development' };
const CRON_ENTRY = { name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: '' };

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager | undefined;
let runner: ContinuousRunner | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abort-starting-tier2-'));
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

/**
 * A real ACP subprocess (fake Kiro) whose newSessionWithPrompt stays pending until kill,
 * so the session is still starting. kill() also terminates the real subprocess.
 */
function holdingSpawner(sessionId: string): ACPClient {
  const cfg = kiro.spawnConfig();
  const real = spawnACPClient(cfg.command, cfg.args, {
    ...cfg.env,
    AGENT_ROUTER_SESSION_ID: sessionId,
  });
  let rejectStart: (err: Error) => void = () => {};
  const pendingStart = new Promise<string>((_resolve, reject) => {
    rejectStart = reject;
  });
  // kill() can run before createSession reaches newSessionWithPrompt (it is still in
  // initialize()), so mark the rejection handled; awaiters still see it.
  pendingStart.catch(() => {});
  return {
    ...real,
    newSessionWithPrompt: () => pendingStart,
    kill: async () => {
      rejectStart(new Error('client killed'));
      await real.kill();
    },
  };
}

function waitUntil(predicate: () => boolean, ms = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error('condition not met in time'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe('daemon shutdown aborts a session that is still starting (Tier 2, task 10.1)', () => {
  it('ends the starting session as shutdown and lets the runner shut down promptly', async () => {
    await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
    mgr = createSessionManager({
      db,
      sessionFiles: sf,
      acpSpawner: (sessionId: string) => holdingSpawner(sessionId),
      log,
      github: staticRoadmapGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'),
      sessionTimeout: {
        inactivityMinutes: 60,
        maxLifetimeMinutes: 60,
        gracePeriodAfterMergeSeconds: 60,
      },
      onSessionEnded: (sessionId, repo, reason) => {
        runner?.notifySessionEnded(sessionId, repo, reason);
      },
    });
    const config = { minFreeDiskGb: 0, repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }] } as unknown as AgentRouterConfig;
    runner = createContinuousRunner({
      getConfig: () => config,
      sessionFiles: sf,
      sessionMgr: mgr,
      github: staticRoadmapGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'),
      log,
    });

    // startRun may not settle while the start is held, so do not await it.
    const starting = runner.startRun({ ...CRON_ENTRY, promptFile: path.join(rootDir, 'prompt.md') }, REPO_CONFIG, 'cron');
    void starting.catch(() => {});

    await waitUntil(() => mgr!.hasActiveSessionForRepo(REPO));
    const sessionId = sf.listSessions().find((m) => m.repo === REPO)?.session_id;
    expect(sessionId).toBeDefined();

    // Same order as the daemon shutdown in src/index.ts.
    runner.beginShutdown();
    await mgr.abortStartingSessions();
    const runnerDone = runner.shutdown().then(() => true);
    const finished = await Promise.race([
      runnerDone,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    expect(finished).toBe(true);

    expect(mgr.hasActiveSessionForRepo(REPO)).toBe(false);
    expect(mgr.getActiveSession(sessionId!)).toBeNull();
    const meta = sf.readMeta(sessionId!);
    expect(meta.status).toBe('abandoned');
    expect(meta.termination_reason).toBe('shutdown');
    expect(typeof meta.terminal_at).toBe('number');
    const stream = fs.readFileSync(sf.getSessionPaths(sessionId!).stream, 'utf8');
    expect(stream).toContain('"type":"session_ended"');
    expect(stream).toContain('"reason":"shutdown"');
    expect(stream).not.toContain('"reason":"failed"');
  });
});
