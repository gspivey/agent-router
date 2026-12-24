/**
 * Tier 1 tests: the adapter that spawned a session is recorded in meta.json and
 * passed back to acpSpawner on resume (Requirements 4.1-4.8, papercuts W4 task 6).
 *
 * Uses mock ACP clients (no subprocess), following session-resume-after-stop.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger, type Logger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';
import type { AgentAdapter } from '../../src/agent-adapter.js';
import { resolveAdapterByName } from '../../src/adapter-map.js';

let rootDir: string;
let sf: SessionFiles;
let db: Database;
let log: Logger;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-adapter-meta-t1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
  log = createLogger({ level: 'error', output: () => {} });
});

afterEach(async () => {
  await db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** Mock ACP client: every operation succeeds; the notification stream never ends. */
function createFakeACP(kiroSessionId: string): ACPClient {
  const neverEnding: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve(kiroSessionId),
    newSessionWithPrompt: () => Promise.resolve(kiroSessionId),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return neverEnding; } } as AsyncIterable<ACPNotification>,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  } satisfies ACPClient;
}

/** Plant an `active` session on disk, simulating pre-stop state. */
function plantSession(sessionId: string, extra: Partial<SessionMeta>): void {
  const paths = sf.createSession(sessionId, 'Test prompt');
  const meta: SessionMeta = {
    session_id: sessionId,
    original_prompt: 'Test prompt',
    status: 'active',
    created_at: Math.floor(Date.now() / 1000) - 60,
    completed_at: null,
    prs: [],
    ...extra,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2) + '\n');
}

interface SpawnCall {
  sessionId: string;
  repo: string | undefined;
  adapterName: string | undefined;
}

describe('createSession records meta.adapter (task 6.1)', () => {
  it('writes the adapter name and passes it as the fourth spawner argument', async () => {
    const calls: SpawnCall[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      adapterNameFor: (repo) => (repo === 'org/local' ? 'opencode' : 'kiro'),
      acpSpawner: (sessionId, repo, _isolation, adapterName) => {
        calls.push({ sessionId, repo, adapterName });
        return createFakeACP('kiro-1');
      },
    });

    const handle = await mgr.createSession('work on it', 'org/local');
    expect(sf.readMeta(handle.sessionId).adapter).toBe('opencode');
    expect(calls).toEqual([{ sessionId: handle.sessionId, repo: 'org/local', adapterName: 'opencode' }]);
    await mgr.shutdown();
  });

  it('records the default adapter name for a session without a repo', async () => {
    const calls: SpawnCall[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      adapterNameFor: (repo) => (repo === 'org/local' ? 'opencode' : 'kiro'),
      acpSpawner: (sessionId, repo, _isolation, adapterName) => {
        calls.push({ sessionId, repo, adapterName });
        return createFakeACP('kiro-2');
      },
    });

    const handle = await mgr.createSession('no repo here');
    expect(sf.readMeta(handle.sessionId).adapter).toBe('kiro');
    expect(calls[0]?.adapterName).toBe('kiro');
    await mgr.shutdown();
  });

  it('writes no adapter and passes undefined when adapterNameFor is not wired', async () => {
    const calls: SpawnCall[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: (sessionId, repo, _isolation, adapterName) => {
        calls.push({ sessionId, repo, adapterName });
        return createFakeACP('kiro-3');
      },
    });

    const handle = await mgr.createSession('unwired', 'org/plain');
    expect(sf.readMeta(handle.sessionId).adapter).toBeUndefined();
    expect(calls[0]?.adapterName).toBeUndefined();
    await mgr.shutdown();
  });
});

describe('resumeSessions passes meta.adapter to acpSpawner (task 6.1)', () => {
  it('passes kiro for a session whose meta.adapter is kiro', async () => {
    plantSession('sess-kiro', { repo: 'org/plain', kiro_session_id: 'kiro-1', adapter: 'kiro' });
    const calls: SpawnCall[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: (sessionId, repo, _isolation, adapterName) => {
        calls.push({ sessionId, repo, adapterName });
        return createFakeACP('kiro-1');
      },
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 1, terminated: 0 });
    expect(calls).toEqual([{ sessionId: 'sess-kiro', repo: 'org/plain', adapterName: 'kiro' }]);
    await mgr.shutdown();
  });

  it('passes undefined for a session planted without meta.adapter', async () => {
    plantSession('sess-legacy', { repo: 'org/plain', kiro_session_id: 'kiro-2' });
    const calls: SpawnCall[] = [];
    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      acpSpawner: (sessionId, repo, _isolation, adapterName) => {
        calls.push({ sessionId, repo, adapterName });
        return createFakeACP('kiro-2');
      },
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 1, terminated: 0 });
    expect(calls).toEqual([{ sessionId: 'sess-legacy', repo: 'org/plain', adapterName: undefined }]);
    await mgr.shutdown();
  });

  it('abandons an opencode session as terminated_by_restart when the repo no longer selects opencode', async () => {
    plantSession('sess-oc', { repo: 'org/local', kiro_session_id: 'kiro-3', adapter: 'opencode' });
    const kiroRepoAdapter: AgentAdapter = {
      name: 'kiro',
      capabilities: () => ({ events: [], perToolMatching: false }),
      spawn: () => {
        throw new Error('not spawned in this test');
      },
      installHooks: async () => {},
      uninstallHooks: async () => {},
    };
    const defaultAdapter: AgentAdapter = kiroRepoAdapter;

    const mgr = createSessionManager({
      db,
      sessionFiles: sf,
      log,
      // The spawner resolves the recorded adapter the way the daemon does; the
      // repo's current entry is a kiro adapter, so opencode cannot be rebuilt.
      acpSpawner: (sessionId, _repo, _isolation, adapterName) => {
        if (adapterName !== undefined) {
          resolveAdapterByName(adapterName, kiroRepoAdapter, defaultAdapter, log, sessionId);
        }
        return createFakeACP('kiro-3');
      },
    });

    const result = await mgr.resumeSessions();
    expect(result).toEqual({ resumed: 0, terminated: 1 });

    const meta = sf.readMeta('sess-oc');
    expect(meta.status).toBe('abandoned');
    expect(meta.termination_reason).toBe('terminated_by_restart');
    expect(meta.adapter).toBe('opencode');
    expect(sf.sessionExists('sess-oc')).toBe(true);
    await mgr.shutdown();
  });
});
