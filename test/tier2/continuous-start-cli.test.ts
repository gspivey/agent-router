/**
 * Tier 2 tests: `start_continuous` over the CLI socket starts a real continuous run (P2.67b).
 *
 * Real session manager and continuous runner, fake Kiro backend, fake GitHub. The op is
 * sent over the daemon's Unix socket, as `agent-router start-continuous` does.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import * as net from 'node:net';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { createContinuousRunner, type ContinuousRunner } from '../../src/continuous-runner.js';
import { createCliServer, type CliServer } from '../../src/cli-server.js';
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
let cliServer: CliServer | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cont-start-cli-tier2-'));
  fs.writeFileSync(path.join(rootDir, 'prompt.md'), 'Advance the ROADMAP by one item.');
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
  kiro = new FakeKiroBackend();
});

afterEach(async () => {
  if (cliServer) await cliServer.shutdown();
  if (runner) await runner.shutdown();
  if (mgr) await mgr.shutdown();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
  cliServer = undefined;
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

/** Send one NDJSON request to the daemon socket and return the parsed reply. */
function ipcRequest(socketPath: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = '';
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          socket.destroy();
          resolve(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(JSON.stringify(req) + '\n');
    });
  });
}

describe('P2.67b: start-continuous over the CLI socket', () => {
  it('starts a run with trigger cli, then refuses a second start while it runs', async () => {
    await kiro.loadScenario(SINGLE_UPDATE_THEN_SILENT);
    const github = staticRoadmapGitHub('### 1.\n- [ ] Task A\n### 2.\n- [ ] Task B\n');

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
        // Long enough that the silent session stays active for the whole test.
        inactivityMinutes: 60,
        maxLifetimeMinutes: 60,
        gracePeriodAfterMergeSeconds: 60,
      },
    });

    const config = {
      minFreeDiskGb: 0,
      repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
      cron: [{ name: 'nightly', schedule: '0 2 * * *', repo: REPO, promptFile: path.join(rootDir, 'prompt.md') }],
    } as unknown as AgentRouterConfig;

    runner = createContinuousRunner({
      getConfig: () => config,
      sessionFiles: sf,
      sessionMgr: mgr,
      github,
      log,
    });

    const socketPath = path.join(rootDir, 'cli.sock');
    cliServer = createCliServer({
      socketPath,
      sessionMgr: mgr,
      sessionFiles: sf,
      log,
      db,
      continuousRunner: runner,
      getConfig: () => config,
    });
    await cliServer.start();

    const first = await ipcRequest(socketPath, { op: 'start_continuous', repo: REPO });
    expect(first).toEqual({ ok: true });

    const state = runner.getRunState(REPO)!;
    expect(state.status).toBe('running');
    expect(state.trigger).toBe('cli');
    const sessionId = state.current_session_id;
    expect(sessionId).toBeTruthy();
    expect(sf.readMeta(sessionId!)?.status).toBe('active');

    const second = await ipcRequest(socketPath, { op: 'start_continuous', repo: REPO });
    expect(String(second['error'])).toMatch(/already running/);
    expect(runner.getRunState(REPO)!.current_session_id).toBe(sessionId);
  }, 30_000);
});
