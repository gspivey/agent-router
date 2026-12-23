/**
 * Tier 2 tests: the green-PR bypass at the inactivity fire (papercuts W1 task 14.1 and 14.2,
 * Requirements 4.2, 4.4, 4.6, 4.8).
 *
 * Drives the full session manager against the fake kiro subprocess with a fake GitHubClient and
 * a 2-second inactivity window. The agent goes silent after one update, so every fire is the
 * inactivity fire. No network, no real GitHub, no real Kiro.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import {
  createSessionManager,
  GREEN_PR_PROMPT_TEXT,
  type SessionManager,
} from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import type { CheckRunSummary, GitHubClient, MergeResult, PullState } from '../../src/github.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SINGLE_UPDATE_THEN_SILENT = path.resolve(__dirname, '../scenarios/single-update-then-silent.json');

const REPO = 'acme/widgets';
const PR_NUMBER = 42;

let rootDir: string;
let dbPath: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager;

/**
 * GitHubClient whose open PR has one check run with the given conclusion. Only getPullState and
 * getCheckRunsForRef are used by the bypass; the other methods are never reached.
 */
function fakeGithub(conclusion: string | null): GitHubClient {
  return {
    async getPullState(_owner: string, _repo: string, prNumber: number): Promise<PullState> {
      return { number: prNumber, state: 'open', merged: false, mergeCommitSha: null, headSha: 'sha-green' };
    },
    async getCheckRunsForRef(): Promise<CheckRunSummary[]> {
      return [{ id: 1, name: 'ci', status: 'completed', conclusion }];
    },
    async mergePullRequest(): Promise<MergeResult> {
      throw new Error('mergePullRequest not used by the green-PR bypass');
    },
    async getFileContents(): Promise<string> {
      throw new Error('getFileContents not used by the green-PR bypass');
    },
  };
}

function makeManager(github: GitHubClient): SessionManager {
  return createSessionManager({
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
      inactivityMinutes: 2 / 60, // 2 seconds
      maxLifetimeMinutes: 60,
      gracePeriodAfterMergeSeconds: 60,
    },
  });
}

/** Start a silent session with one open registered PR; returns its id and session directory. */
async function startSessionWithPR(): Promise<{ sessionId: string; dir: string }> {
  await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
  const handle = await mgr.createSession('Build the widget');
  await mgr.registerPR(handle.sessionId, REPO, PR_NUMBER);
  return { sessionId: handle.sessionId, dir: handle.paths.dir };
}

function readPromptSources(dir: string): Array<{ source: string; prompt: string }> {
  const content = fs.readFileSync(path.join(dir, 'prompts.log'), 'utf-8').trim();
  if (!content) return [];
  return content
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as { source: string; prompt: string });
}

function greenPrompts(dir: string): Array<{ source: string; prompt: string }> {
  return readPromptSources(dir).filter((p) => p.prompt === GREEN_PR_PROMPT_TEXT);
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'green-pr-bypass-tier2-'));
  dbPath = path.join(rootDir, 'agent-router.db');
  sf = createSessionFiles(rootDir);
  db = initDatabase(dbPath);
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
});

afterEach(async () => {
  if (mgr) {
    await mgr.shutdown();
  }
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('green-PR bypass at the inactivity fire', () => {
  it('testGreenPRBypassInjectsPrompt: an all-green session gets the merge prompt, not a timeout', async () => {
    mgr = makeManager(fakeGithub('success'));
    const { sessionId, dir } = await startSessionWithPR();

    // Past the first 2s fire: the bypass injects instead of terminating.
    await new Promise((r) => setTimeout(r, 2800));

    expect(mgr.getActiveSession(sessionId)).not.toBeNull();
    expect(sf.readMeta(sessionId).green_pr_injected).toBe(true);
    const injected = greenPrompts(dir);
    expect(injected).toHaveLength(1);
    expect(injected[0]!.source).toBe('router');
  }, 15_000);

  it('testGreenPRBypassFiresOnceOnFirstGreen and testGreenPRBypassRespectsSecondTimeout: the second fire terminates without a second injection', async () => {
    mgr = makeManager(fakeGithub('success'));
    const { sessionId, dir } = await startSessionWithPR();

    // First fire injects; the restarted timer's second fire (~4s) terminates the session.
    await new Promise((r) => setTimeout(r, 5500));

    expect(mgr.getActiveSession(sessionId)).toBeNull();
    const meta = sf.readMeta(sessionId) as SessionMeta;
    expect(meta.status).toBe('failed');
    expect(meta.termination_reason).toBe('timeout_inactivity');
    expect(greenPrompts(dir)).toHaveLength(1);
  }, 15_000);

  it('testGreenPRBypassDoesNotTriggerWhenNotGreen: a red check times out as before', async () => {
    mgr = makeManager(fakeGithub('failure'));
    const { sessionId, dir } = await startSessionWithPR();

    await new Promise((r) => setTimeout(r, 3000));

    expect(mgr.getActiveSession(sessionId)).toBeNull();
    const meta = sf.readMeta(sessionId) as SessionMeta;
    expect(meta.termination_reason).toBe('timeout_inactivity');
    expect(meta.green_pr_injected).toBeUndefined();
    expect(greenPrompts(dir)).toHaveLength(0);
  }, 15_000);

  it('testGreenPRBypassInjectionRejectionFallsThrough: a rejected injection terminates with timeout_inactivity', async () => {
    mgr = makeManager(fakeGithub('success'));
    const { sessionId } = await startSessionWithPR();
    const rejecting = vi.fn(async (): Promise<void> => {
      throw new Error('sendPrompt failed');
    });
    mgr.injectPrompt = rejecting;

    await new Promise((r) => setTimeout(r, 2800));

    expect(rejecting).toHaveBeenCalledTimes(1);
    expect(mgr.getActiveSession(sessionId)).toBeNull();
    const meta = sf.readMeta(sessionId) as SessionMeta;
    expect(meta.status).toBe('failed');
    expect(meta.termination_reason).toBe('timeout_inactivity');
  }, 15_000);

  it('testGreenPRBypassSkipsSecondInjectionAfterRestart: a persisted flag means no injection', async () => {
    mgr = makeManager(fakeGithub('success'));
    const { sessionId, dir } = await startSessionWithPR();
    // Simulate the flag persisted by an earlier daemon run.
    sf.updateMeta(sessionId, { green_pr_injected: true });

    await new Promise((r) => setTimeout(r, 3000));

    expect(mgr.getActiveSession(sessionId)).toBeNull();
    expect(sf.readMeta(sessionId).termination_reason).toBe('timeout_inactivity');
    expect(greenPrompts(dir)).toHaveLength(0);
  }, 15_000);
});
