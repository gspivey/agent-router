/**
 * Tier 1 — `agent-router prompt --session-id` resolves short prefixes.
 *
 * `resolveSessionPrefix` in bin/agent-router.ts is not exported and the CLI
 * calls main() on import, so these tests run the real CLI as a subprocess
 * against a temporary AGENT_ROUTER_HOME. A stub Unix socket at <home>/sock
 * records the inject_prompt request and answers { ok: true }; no daemon and no
 * network are involved.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = path.join(REPO_ROOT, 'bin', 'agent-router.mjs');

const SESSION_A = 'aaaa1111-0000-4000-8000-000000000001';
const SESSION_A2 = 'aaaa2222-0000-4000-8000-000000000002';
const SESSION_B = 'bbbb3333-0000-4000-8000-000000000003';

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

let home: string;
let promptFile: string;
let server: net.Server;
let requests: Record<string, unknown>[];

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-prefix-'));
  promptFile = path.join(home, 'prompt.txt');
  fs.writeFileSync(promptFile, 'hi');
  requests = [];
  server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      requests.push(JSON.parse(buffer.slice(0, idx)) as Record<string, unknown>);
      socket.end(JSON.stringify({ ok: true }) + '\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(home, 'sock'), resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
});

function makeSessions(ids: readonly string[]): void {
  const sessionsDir = path.join(home, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  for (const id of ids) fs.mkdirSync(path.join(sessionsDir, id));
}

function runPrompt(sessionIdArg: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI, 'prompt', '--session-id', sessionIdArg, '--file', promptFile],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, AGENT_ROUTER_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('prompt --session-id prefix resolution', () => {
  it('testExactIdPassThrough: a full id is sent unchanged', async () => {
    makeSessions([SESSION_A, SESSION_B]);
    const result = await runPrompt(SESSION_A);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Prompt injected.');
    expect(requests).toHaveLength(1);
    expect(requests[0]!['op']).toBe('inject_prompt');
    expect(requests[0]!['session_id']).toBe(SESSION_A);
  }, 30_000);

  it('testValidPrefixResolves: a longer unique prefix resolves to the full id', async () => {
    makeSessions([SESSION_A, SESSION_B]);
    const result = await runPrompt('bbbb3333');
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!['session_id']).toBe(SESSION_B);
  }, 30_000);

  it('testShortPrefixResolves: a 1-3 character unique prefix resolves to the full id', async () => {
    makeSessions([SESSION_A, SESSION_B]);
    const result = await runPrompt('b');
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!['session_id']).toBe(SESSION_B);
  }, 30_000);

  it('testZeroPrefixExitsOne: a prefix matching no session exits 1 without contacting the daemon', async () => {
    makeSessions([SESSION_A, SESSION_B]);
    const result = await runPrompt('cc');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Error: no session matching prefix "cc"');
    expect(requests).toHaveLength(0);
  }, 30_000);

  it('testMultiPrefixListsIds: an ambiguous prefix exits 1 and lists every matching id', async () => {
    makeSessions([SESSION_A, SESSION_A2, SESSION_B]);
    const result = await runPrompt('aaaa');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Error: ambiguous prefix "aaaa" matches 2 sessions:');
    const lines = result.stderr.split('\n').map((l) => l.trim());
    expect(lines).toContain(SESSION_A);
    expect(lines).toContain(SESSION_A2);
    expect(lines).not.toContain(SESSION_B);
    expect(requests).toHaveLength(0);
  }, 30_000);
});
