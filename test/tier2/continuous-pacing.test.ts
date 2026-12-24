/**
 * Tier 2 tests: the pacing gate in a continuous run, against the real session manager and the
 * fake Kiro backend (papercuts W4, tasks 8.1 and 8.2).
 *
 * A blocked usage file holds the run's first spawn: the real session manager creates no session
 * and the run shows `held_pacing` in `listRuns`. A fresh file below the thresholds lets the same
 * run start a real session. The 10-minute re-check is covered in Tier 1 with fake timers.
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
import type { AgentRouterConfig } from '../../src/config.js';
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
let pacingPath: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-pacing-tier2-'));
  fs.writeFileSync(path.join(rootDir, 'prompt.md'), 'Advance the ROADMAP by one item.');
  pacingPath = path.join(rootDir, 'pacing.json');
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

function writePacing(pct5h: number): void {
  fs.writeFileSync(pacingPath, JSON.stringify({ t: Math.floor(Date.now() / 1000), pct_5h: pct5h, pct_7d: 0.1 }));
}

/** Builds a real session manager backed by the fake Kiro, plus a continuous runner gated by `pacing`. */
function buildRunner(): { runner: ContinuousRunner } {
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

  const config = {
    minFreeDiskGb: 0,
    repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
    pacing: { pacingFilePath: pacingPath, pauseAt5h: 0.9, pauseAt7d: 0.9 },
  } as unknown as AgentRouterConfig;

  runner = createContinuousRunner({
    getConfig: () => config,
    sessionFiles: sf,
    sessionMgr: mgr,
    github: staticRoadmapGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n'),
    log,
  });
  return { runner };
}

const CRON_ENTRY = { name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: '' };
const REPO_CONFIG = { owner: OWNER, name: REPO_NAME, baseBranch: 'development' };

describe('pacing gate in a continuous run (real session manager)', () => {
  it('a blocked usage file holds the first spawn: no session, run shows held_pacing', async () => {
    writePacing(0.95);
    const { runner: r } = buildRunner();
    await r.startRun({ ...CRON_ENTRY, promptFile: path.join(rootDir, 'prompt.md') }, REPO_CONFIG, 'cron');

    expect(mgr!.hasActiveSessionForRepo(REPO)).toBe(false);
    expect(r.getRunState(REPO)!.phase).toBe('held_pacing');
    expect(r.listRuns()).toEqual([
      expect.objectContaining({ repo: REPO, status: 'running', phase: 'held_pacing', current_session_id: null }),
    ]);

    r.requestStop(REPO);
    expect(r.listRuns()[0]!.status).toBe('stopped');
    expect(r.listRuns()[0]!.stop_reason).toBe('operator_request');
    expect(r.listRuns()[0]!.phase).toBeUndefined();
  });

  it('a fresh file below both thresholds lets the run start a real session', async () => {
    await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
    writePacing(0.5);
    const { runner: r } = buildRunner();
    await r.startRun({ ...CRON_ENTRY, promptFile: path.join(rootDir, 'prompt.md') }, REPO_CONFIG, 'cron');

    expect(mgr!.hasActiveSessionForRepo(REPO)).toBe(true);
    expect(r.getRunState(REPO)!.phase).toBe('session_active');
    expect(r.listRuns()[0]!.phase).toBeUndefined();
    expect(r.getRunState(REPO)!.current_session_id).not.toBeNull();
  });
});
