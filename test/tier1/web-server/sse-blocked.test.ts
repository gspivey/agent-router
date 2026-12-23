import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createSSEBroker, type SSEBroker } from '../../../src/sse-broker.js';
import { createSessionFiles, type SessionFiles } from '../../../src/session-files.js';
import { createLogger } from '../../../src/log.js';

describe('SSEBroker closes a blocked session', () => {
  let rootDir: string;
  let sessionFiles: SessionFiles;
  let broker: SSEBroker;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sse-blocked-'));
    sessionFiles = createSessionFiles(rootDir);
    const log = createLogger({ level: 'error', output: () => {} });
    broker = createSSEBroker({ sessionFiles, rootDir, log, pollIntervalMs: 50 });
  });

  afterEach(() => {
    broker.shutdown();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('testSubscribeClosesForBlockedSession', () => {
    const sessionId = 'blocked-session-1';
    const sessDir = path.join(rootDir, 'sessions', sessionId);
    fs.mkdirSync(sessDir, { recursive: true });
    // No session_ended line: only the blocked meta status may close the stream.
    fs.writeFileSync(path.join(sessDir, 'stream.log'), '{"type":"agent_message","ts":"1"}\n');
    fs.writeFileSync(
      path.join(sessDir, 'meta.json'),
      JSON.stringify({ status: 'blocked', created_at: Date.now(), termination_reason: 'blocked' }),
    );

    const closed: string[] = [];
    broker.subscribe(sessionId, undefined, () => {}, () => { closed.push('closed'); });

    // The backlog is replayed, then the stream is closed because the session is terminal.
    expect(closed).toEqual(['closed']);
  });
});
