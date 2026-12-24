/**
 * Tier 2 tests: build-output cleanup on the operator terminate path and the shutdown of a
 * resumable session (continuous-mode-papercuts-w3 task 6.1, design C3).
 *
 * Full session manager and CLI server against the fake Kiro backend, with the real cleanup
 * (fs.promises.rm) confined to a temporary agent-runs directory. No network, no real agent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as url from 'node:url';
import { createCliServer, type CliServer } from '../../src/cli-server.js';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import { spawnACPClient } from '../../src/acp.js';
import { FakeKiroBackend } from '../harness/fake-kiro.js';
import { TestCli } from '../harness/test-cli.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const SIMPLE_ECHO_SCENARIO = path.resolve(__dirname, '../scenarios/simple-echo.json');

let rootDir: string;
let agentRunsDir: string;
let socketPath: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;
let kiro: FakeKiroBackend;
let mgr: SessionManager;
let cliServer: CliServer;
let cli: TestCli;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-cleanup-tier2-'));
  agentRunsDir = path.join(rootDir, 'agent-runs');
  fs.mkdirSync(agentRunsDir, { recursive: true });
  socketPath = path.join(rootDir, 'sock');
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
    agentRunsDir,
  });

  cliServer = createCliServer({ socketPath, sessionMgr: mgr, sessionFiles: sf, log });
  await cliServer.start();
  cli = new TestCli(socketPath);
});

afterEach(async () => {
  await cliServer.shutdown();
  await mgr.shutdown();
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** A clone under the agent-runs directory with build outputs, as a repo-bound session leaves it. */
function makeClone(name: string): { clone: string; target: string; nodeModules: string } {
  const clone = path.join(agentRunsDir, name);
  const target = path.join(clone, 'target');
  const nodeModules = path.join(clone, 'node_modules');
  fs.mkdirSync(path.join(target, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(target, 'debug', 'artifact.bin'), 'x'.repeat(1024));
  fs.mkdirSync(nodeModules, { recursive: true });
  fs.writeFileSync(path.join(nodeModules, 'index.js'), 'module.exports = {};');
  return { clone, target, nodeModules };
}

async function waitForGone(paths: string[], timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (paths.some((p) => fs.existsSync(p))) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for removal of ${paths.join(', ')}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('build-output cleanup through the daemon (task 6.1)', () => {
  it('kill removes target/ and node_modules/ of the killed session clone', async () => {
    const session = await cli.newSession('Session whose clone is cleaned on kill');
    const sessionId = session.session_id;
    const { clone, target, nodeModules } = makeClone('clone-kill');
    sf.updateMeta(sessionId, { worktree_path: clone });

    const result = await cli.killSession(sessionId);
    expect(result.ok).toBe(true);

    await waitForGone([target, nodeModules]);
    expect(fs.existsSync(clone)).toBe(true);
    expect(sf.readMeta(sessionId).status).toBe('abandoned');
  });

  it('shutdown of a resumable session keeps its build outputs for the next start', async () => {
    const session = await cli.newSession('Resumable session keeps its build outputs');
    const sessionId = session.session_id;
    const { clone, target, nodeModules } = makeClone('clone-resumable');
    sf.updateMeta(sessionId, { worktree_path: clone });

    await mgr.shutdown();

    // A resumable session is detached, not ended: no cleanup starts, so nothing is removed.
    expect(sf.readMeta(sessionId).status).toBe('active');
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(nodeModules)).toBe(true);
  });
});
