/**
 * Tier 1 tests: `createSession` records the ROADMAP item it was started for (papercuts W2
 * task 9.1, design C10).
 *
 * Real session manager + real session files; a never-ending fake ACP client. No daemon, no network.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSessionManager, type SessionManager } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles } from '../../src/session-files.js';
import { initDatabase, type Database } from '../../src/db.js';
import { createLogger } from '../../src/log.js';
import type { ACPClient, ACPNotification } from '../../src/acp.js';

let rootDir: string;
let sf: SessionFiles;
let db: Database;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-item-tier1-'));
  sf = createSessionFiles(rootDir);
  db = initDatabase(path.join(rootDir, 'agent-router.db'));
});

afterEach(() => {
  db.shutdown();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function createFakeACP(): ACPClient {
  const never: AsyncIterableIterator<ACPNotification> = {
    [Symbol.asyncIterator]() { return this; },
    next() { return new Promise<IteratorResult<ACPNotification>>(() => {}); },
    return() { return Promise.resolve({ done: true, value: undefined }); },
    throw() { return Promise.resolve({ done: true, value: undefined }); },
  };
  return {
    initialize: () => Promise.resolve(),
    newSession: () => Promise.resolve('fake-session-id'),
    newSessionWithPrompt: () => Promise.resolve('fake-session-id'),
    loadSession: () => Promise.resolve(),
    sendPrompt: () => Promise.resolve(),
    cancel: () => {},
    notifications: { [Symbol.asyncIterator]() { return never; } } as AsyncIterable<ACPNotification>,
    sessionEnded: new Promise(() => {}),
    close: () => Promise.resolve(),
    kill: () => Promise.resolve(),
  } satisfies ACPClient;
}

function build(): SessionManager {
  const log = createLogger({ level: 'error', output: () => {} });
  return createSessionManager({
    db,
    sessionFiles: sf,
    acpSpawner: () => createFakeACP(),
    log,
    sessionTimeout: { inactivityMinutes: 60, maxLifetimeMinutes: 60, gracePeriodAfterMergeSeconds: 60 },
  });
}

describe('createSession records the item', () => {
  it('testCreateSessionWritesItem: meta.item is the item passed as the fourth argument', async () => {
    const mgr = build();
    const handle = await mgr.createSession('prompt', 'o/r', undefined, '151b');
    expect(sf.readMeta(handle.sessionId).item).toBe('151b');
    await mgr.shutdown();
  });

  it('testCreateSessionWritesItemWithoutRepo: the item is stored even when no repo is passed', async () => {
    const mgr = build();
    const handle = await mgr.createSession('prompt', undefined, undefined, '152');
    expect(sf.readMeta(handle.sessionId).item).toBe('152');
    await mgr.shutdown();
  });

  it('testCreateSessionWithoutItemOmitsField: no item argument leaves the field out of meta.json', async () => {
    const mgr = build();
    const handle = await mgr.createSession('prompt', 'o/r');
    expect(Object.keys(sf.readMeta(handle.sessionId))).not.toContain('item');
    await mgr.shutdown();
  });
});
