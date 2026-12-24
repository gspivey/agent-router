/**
 * Tier 2 tests: `unhold` over the CLI socket releases held items on disk (papercuts W2 task 13.1).
 *
 * Real session files and a real CLI socket, as `agent-router unhold` uses. Blocked sessions are
 * written to disk; after the op, the holds derived from those session files change as the
 * operator expects (requirements 5.10, 5.11, 5.12).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { createSessionFiles } from '../../src/session-files.js';
import { createLogger, type Logger } from '../../src/log.js';
import { createCliServer, type CliServer } from '../../src/cli-server.js';
import { deriveHolds } from '../../src/holds.js';
import type { SessionManager } from '../../src/session-mgr.js';
import type { AgentRouterConfig } from '../../src/config.js';

const OWNER = 'myorg';
const REPO_NAME = 'myrepo';
const REPO = `${OWNER}/${REPO_NAME}`;

let rootDir: string;
let sf: ReturnType<typeof createSessionFiles>;
let log: Logger;
let cliServer: CliServer | undefined;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unhold-tier2-'));
  sf = createSessionFiles(rootDir);
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  if (cliServer) await cliServer.shutdown();
  cliServer = undefined;
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** Write a session that ended `blocked` on `item` (or with no item when `item` is undefined). */
function writeBlockedSession(sessionId: string, createdAt: number, item: string | undefined): void {
  sf.createSession(sessionId, 'Work on the queue.');
  sf.updateMeta(sessionId, {
    repo: REPO,
    status: 'blocked',
    termination_reason: 'blocked',
    created_at: createdAt,
    completed_at: createdAt + 1,
    blocked: {
      question: 'Need a credential.',
      reason_code: 'credential',
      ...(item !== undefined ? { item } : {}),
    },
  });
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

describe('unhold over the CLI socket', () => {
  it('releases the named item, then the run-wide hold, and leaves other holds in place', async () => {
    writeBlockedSession('s-151a', 100, '151a');
    writeBlockedSession('s-151b', 200, '151b');
    writeBlockedSession('s-run', 300, undefined);

    const config = {
      repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
      cron: [],
    } as unknown as AgentRouterConfig;

    const socketPath = path.join(rootDir, 'cli.sock');
    cliServer = createCliServer({
      socketPath,
      sessionMgr: {} as unknown as SessionManager,
      sessionFiles: sf,
      log,
      getConfig: () => config,
      blockedReleaseWriter: sf,
    });
    await cliServer.start();

    const before = deriveHolds(sf.listSessions(), REPO);
    expect([...before.items].sort()).toEqual(['151a', '151b']);
    expect(before.runHeld).toBe(true);

    const one = await ipcRequest(socketPath, { op: 'unhold', repo: REPO, item: '151a' });
    expect(one).toEqual({ ok: true, released: 1 });
    expect(typeof sf.readMeta('s-151a').blocked?.released_at).toBe('number');
    expect(sf.readMeta('s-151b').blocked?.released_at).toBeUndefined();

    const afterOne = deriveHolds(sf.listSessions(), REPO);
    expect([...afterOne.items]).toEqual(['151b']);
    expect(afterOne.runHeld).toBe(true);

    const rest = await ipcRequest(socketPath, { op: 'unhold', repo: REPO });
    expect(rest).toEqual({ ok: true, released: 2 });

    const afterAll = deriveHolds(sf.listSessions(), REPO);
    expect(afterAll.items.size).toBe(0);
    expect(afterAll.runHeld).toBe(false);
  });

  it('refuses a repo that is not configured and changes no session', async () => {
    writeBlockedSession('s-151a', 100, '151a');

    const config = {
      repos: [{ owner: OWNER, name: REPO_NAME, continuous: true, baseBranch: 'development' }],
      cron: [],
    } as unknown as AgentRouterConfig;

    const socketPath = path.join(rootDir, 'cli.sock');
    cliServer = createCliServer({
      socketPath,
      sessionMgr: {} as unknown as SessionManager,
      sessionFiles: sf,
      log,
      getConfig: () => config,
      blockedReleaseWriter: sf,
    });
    await cliServer.start();

    const res = await ipcRequest(socketPath, { op: 'unhold', repo: 'other-org/other-repo' });

    expect(res).toEqual({ error: 'Repo "other-org/other-repo" is not configured' });
    expect(sf.readMeta('s-151a').blocked?.released_at).toBeUndefined();
  });
});
