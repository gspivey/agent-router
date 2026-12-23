/**
 * Tier 1 tests for buildOpencodeLaunch (continuous-mode-papercuts-w4, task 2.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.1–2.3, design C2.
 * Pure function: no process is spawned, so no network, no real opencode.
 */
import { describe, it, expect } from 'vitest';
import { buildOpencodeLaunch } from '../../src/adapters/opencode-launch.js';
import type { McpServerEntry } from '../../src/acp.js';

const MODEL = 'omlx/Qwen3.6-35B-A3B-oQ4';
const GATE = ['flock', 'gate.lock'];

const EXPECTED_PERMISSION = {
  read: 'allow',
  edit: 'allow',
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  bash: 'allow',
  todowrite: 'allow',
  external_directory: 'allow',
  question: 'deny',
  task: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  doom_loop: 'deny',
  lsp: 'deny',
  skill: 'deny',
};

function configOf(env: Record<string, string>): unknown {
  const raw = env['OPENCODE_CONFIG_CONTENT'];
  if (raw === undefined) throw new Error('OPENCODE_CONFIG_CONTENT missing');
  return JSON.parse(raw);
}

describe('buildOpencodeLaunch — argv', () => {
  it('without a session id, runs gate then opencode run with the prompt after --', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'do the thing',
      env: {},
      mcpServers: [],
    });
    expect(launch.file).toBe('flock');
    expect(launch.args).toEqual([
      'gate.lock',
      'opencode',
      'run',
      '--format',
      'json',
      '--model',
      MODEL,
      '--',
      'do the thing',
    ]);
  });

  it('with a session id, adds --session <id> before the --', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'continue',
      sessionId: 'ses_fake1',
      env: {},
      mcpServers: [],
    });
    expect(launch.args).toEqual([
      'gate.lock',
      'opencode',
      'run',
      '--format',
      'json',
      '--model',
      MODEL,
      '--session',
      'ses_fake1',
      '--',
      'continue',
    ]);
  });

  it('uses a one-element gateCommand with no extra prefix arguments', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: ['/opt/fake-opencode.sh'],
      model: MODEL,
      prompt: 'hi',
      env: {},
      mcpServers: [],
    });
    expect(launch.file).toBe('/opt/fake-opencode.sh');
    expect(launch.args.slice(0, 2)).toEqual(['opencode', 'run']);
  });

  it('places -- before a prompt that starts with a dash', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: '--auto please',
      env: {},
      mcpServers: [],
    });
    const dashIdx = launch.args.indexOf('--');
    expect(dashIdx).toBeGreaterThan(-1);
    expect(launch.args[dashIdx + 1]).toBe('--auto please');
    expect(launch.args[dashIdx - 1]).toBe(MODEL);
  });

  it('never contains --auto', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'x',
      sessionId: 'ses_1',
      env: {},
      mcpServers: [],
    });
    expect(launch.args).not.toContain('--auto');
  });
});

describe('buildOpencodeLaunch — environment', () => {
  it('keeps the spawn environment and adds OPENCODE_CONFIG_CONTENT', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'x',
      env: { WORKDIR: '/wt/session', PATH: '/usr/bin' },
      mcpServers: [],
    });
    expect(launch.env['WORKDIR']).toBe('/wt/session');
    expect(launch.env['PATH']).toBe('/usr/bin');
    expect(typeof launch.env['OPENCODE_CONFIG_CONTENT']).toBe('string');
  });

  it('OPENCODE_CONFIG_CONTENT holds the exact permission map and no mcp key when no servers', () => {
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'x',
      env: {},
      mcpServers: [],
    });
    expect(configOf(launch.env)).toEqual({ permission: EXPECTED_PERMISSION });
  });

  it('translates each McpServerEntry into a local mcp entry with an environment record', () => {
    const servers: McpServerEntry[] = [
      {
        name: 'agent-router',
        command: 'node',
        args: ['dist/mcp.js', '--verbose'],
        env: [
          { name: 'AR_SOCKET', value: '/tmp/s.sock' },
          { name: 'AR_SESSION', value: 'abc' },
        ],
      },
      {
        name: 'docs',
        command: 'docs-server',
        args: [],
        env: [],
      },
    ];
    const launch = buildOpencodeLaunch({
      gateCommand: GATE,
      model: MODEL,
      prompt: 'x',
      env: {},
      mcpServers: servers,
    });
    expect(configOf(launch.env)).toEqual({
      permission: EXPECTED_PERMISSION,
      mcp: {
        'agent-router': {
          type: 'local',
          command: ['node', 'dist/mcp.js', '--verbose'],
          environment: { AR_SOCKET: '/tmp/s.sock', AR_SESSION: 'abc' },
          enabled: true,
        },
        docs: {
          type: 'local',
          command: ['docs-server'],
          environment: {},
          enabled: true,
        },
      },
    });
  });
});
