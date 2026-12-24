/**
 * Tier 2 tests: the one-shot cron path picks a ROADMAP item and runs it.
 * Papercuts W2 task 11.1 (design C12).
 *
 * Drives `fireOneShotCron` against a real session manager, real SQLite and the fake Kiro
 * backend. The GitHub side is a stub that serves ROADMAP content.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { createSessionManager, type SessionManager, type SessionBlocker } from '../../src/session-mgr.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { fireOneShotCron } from '../../src/one-shot-item.js';
import type { GitHubClient } from '../../src/github.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SIMPLE_ECHO_SCENARIO = path.resolve(__dirname, '../scenarios/simple-echo.json');

const ROADMAP = [
  '## Active Roadmap',
  '',
  '### 151a. Done item',
  '',
  '- [x] Complete · PR: #1',
  '',
  '### 152. Open item',
  '',
  '- [ ] Complete · PR: —',
].join('\n');

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager & SessionBlocker;

function stubGitHub(content: string): Pick<GitHubClient, 'getFileContents'> {
  return { getFileContents: async () => content };
}

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-item-tier2-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
  await kiro.loadScenario(SIMPLE_ECHO_SCENARIO);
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
  });
});

afterEach(async () => {
  await mgr.shutdown();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('one-shot cron item selection (tier 2)', () => {
  it('creates a session whose meta and prompt name the first open ROADMAP item', async () => {
    let fired = 0;
    const sessionId = await fireOneShotCron({
      github: stubGitHub(ROADMAP),
      sessionMgr: mgr,
      log,
      repo: 'myorg/myrepo',
      promptContent: 'Scheduled work instructions.',
      markFired: () => { fired += 1; },
    });

    expect(sessionId).not.toBeNull();
    expect(fired).toBe(1);
    const meta = sf.readMeta(sessionId as string);
    expect(meta.item).toBe('152');
    expect(meta.repo).toBe('myorg/myrepo');
    expect(meta.original_prompt).toContain('Work on ROADMAP item 152.');
    expect(meta.original_prompt).toContain('Scheduled work instructions.');
  });

  it('creates no session and does not mark the cron fired when the ROADMAP has no open item', async () => {
    let fired = 0;
    const sessionId = await fireOneShotCron({
      github: stubGitHub('### 151a. Done\n\n- [x] Complete'),
      sessionMgr: mgr,
      log,
      repo: 'myorg/myrepo',
      promptContent: 'Scheduled work instructions.',
      markFired: () => { fired += 1; },
    });

    expect(sessionId).toBeNull();
    expect(fired).toBe(0);
    expect(sf.listSessions().filter((s) => s.repo === 'myorg/myrepo')).toHaveLength(0);
  });

  it('skips a held item and names the skip list in the prompt (papercuts W2 task 16.1)', async () => {
    const roadmap = `${ROADMAP}\n\n### 153. Later item\n\n- [ ] Complete · PR: —`;
    const first = await mgr.createSession('Earlier work.', 'myorg/myrepo', undefined, '152');
    await mgr.blockSession(first.sessionId, { item: '152', reason_code: 'toolchain' });

    let fired = 0;
    const sessionId = await fireOneShotCron({
      github: stubGitHub(roadmap),
      sessionMgr: mgr,
      log,
      repo: 'myorg/myrepo',
      promptContent: 'Scheduled work instructions.',
      markFired: () => { fired += 1; },
      sessions: sf.listSessions(),
    });

    expect(sessionId).not.toBeNull();
    expect(fired).toBe(1);
    const meta = sf.readMeta(sessionId as string);
    expect(meta.item).toBe('153');
    expect(meta.original_prompt).toContain('Work on ROADMAP item 153.');
    expect(meta.original_prompt).toContain('Held items (skip these): 152.');
  });

  it('creates no session for a repo with a run-wide hold (papercuts W2 task 16.1)', async () => {
    const first = await mgr.createSession('Earlier work.', 'myorg/myrepo');
    await mgr.blockSession(first.sessionId, { reason_code: 'access' });

    let fired = 0;
    const sessionId = await fireOneShotCron({
      github: stubGitHub(ROADMAP),
      sessionMgr: mgr,
      log,
      repo: 'myorg/myrepo',
      promptContent: 'Scheduled work instructions.',
      markFired: () => { fired += 1; },
      sessions: sf.listSessions(),
    });

    expect(sessionId).toBeNull();
    expect(fired).toBe(0);
    expect(sf.listSessions().filter((s) => s.repo === 'myorg/myrepo')).toHaveLength(1);
  });
});
