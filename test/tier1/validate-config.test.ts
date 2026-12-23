import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig } from '../../src/config.js';
import { FatalError } from '../../src/errors.js';

/**
 * Helper: create a temp file that is executable, returning its path.
 * Cleaned up in afterEach via the tempFiles array.
 */
const tempFiles: string[] = [];

function createExecutable(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-config-'));
  const filePath = path.join(dir, 'fake-kiro');
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(filePath, 0o755);
  tempFiles.push(dir);
  return filePath;
}

afterEach(() => {
  for (const dir of tempFiles) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempFiles.length = 0;
});

function validConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    port: 3000,
    webhookSecret: 'test-secret',
    kiroPath: createExecutable(),
    rateLimit: { perPRSeconds: 60 },
    repos: [{ owner: 'myorg', name: 'myrepo' }],
    cron: [],
    ...overrides,
  };
}

describe('validateConfig', () => {
  // --- Happy path ---

  it('accepts a valid minimal config', () => {
    const cfg = validConfig();
    const result = validateConfig(cfg);
    expect(result.port).toBe(3000);
    expect(result.webhookSecret).toBe('test-secret');
    expect(result.repos).toHaveLength(1);
    expect(result.cron).toHaveLength(0);
  });

  it('accepts a config with cron entries matching repos', () => {
    const cfg = validConfig({
      cron: [{ name: 'sweep', schedule: '0 */2 * * *', repo: 'myorg/myrepo', promptFile: '/path/to/prompt.md' }],
    });
    const result = validateConfig(cfg);
    expect(result.cron).toHaveLength(1);
    expect(result.cron[0]!.name).toBe('sweep');
    expect(result.cron[0]!.promptFile).toBe('/path/to/prompt.md');
  });

  it('accepts port at lower bound (1)', () => {
    const result = validateConfig(validConfig({ port: 1 }));
    expect(result.port).toBe(1);
  });

  it('accepts port at upper bound (65535)', () => {
    const result = validateConfig(validConfig({ port: 65535 }));
    expect(result.port).toBe(65535);
  });

  it('defaults rateLimit.perPRSeconds to 60 when rateLimit is omitted', () => {
    const cfg = validConfig();
    delete cfg['rateLimit'];
    const result = validateConfig(cfg);
    expect(result.rateLimit.perPRSeconds).toBe(60);
  });

  it('preserves roadmapPath on repos when provided', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', roadmapPath: './ROADMAP.md' }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.roadmapPath).toBe('./ROADMAP.md');
  });

  it('preserves per-repo token when provided', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', token: 'ghp_abc' }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.token).toBe('ghp_abc');
  });

  it('omits per-repo token when not provided', () => {
    const cfg = validConfig({ repos: [{ owner: 'org', name: 'repo' }] });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.token).toBeUndefined();
  });

  it('throws FatalError when per-repo token is empty', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: 'org', name: 'repo', token: '' }] })),
    ).toThrow(/token/i);
  });

  it('throws FatalError when per-repo token is not a string', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: 'org', name: 'repo', token: 42 }] })),
    ).toThrow(/token/i);
  });

  it('preserves defaultGithubToken when provided', () => {
    const cfg = validConfig({ defaultGithubToken: 'ghp_default' });
    const result = validateConfig(cfg);
    expect(result.defaultGithubToken).toBe('ghp_default');
  });

  it('omits defaultGithubToken when not provided', () => {
    const cfg = validConfig({});
    const result = validateConfig(cfg);
    expect(result.defaultGithubToken).toBeUndefined();
  });

  it('throws FatalError when defaultGithubToken is empty', () => {
    expect(() => validateConfig(validConfig({ defaultGithubToken: '' }))).toThrow(/defaultGithubToken/i);
  });

  // --- Non-object config ---

  it('throws FatalError when config is null', () => {
    expect(() => validateConfig(null)).toThrow(FatalError);
  });

  it('throws FatalError when config is a string', () => {
    expect(() => validateConfig('bad')).toThrow(FatalError);
  });

  it('throws FatalError when config is an array', () => {
    expect(() => validateConfig([])).toThrow(FatalError);
  });

  // --- Port validation ---

  it('throws FatalError when port is missing', () => {
    const cfg = validConfig();
    delete cfg['port'];
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/port/i);
  });

  it('throws FatalError when port is 0', () => {
    expect(() => validateConfig(validConfig({ port: 0 }))).toThrow(FatalError);
  });

  it('throws FatalError when port is 65536', () => {
    expect(() => validateConfig(validConfig({ port: 65536 }))).toThrow(FatalError);
  });

  it('throws FatalError when port is a float', () => {
    expect(() => validateConfig(validConfig({ port: 3000.5 }))).toThrow(FatalError);
  });

  it('throws FatalError when port is negative', () => {
    expect(() => validateConfig(validConfig({ port: -1 }))).toThrow(FatalError);
  });

  it('throws FatalError when port is a string', () => {
    expect(() => validateConfig(validConfig({ port: '3000' }))).toThrow(FatalError);
  });

  // --- webhookSecret validation ---

  it('throws FatalError when webhookSecret is missing', () => {
    const cfg = validConfig();
    delete cfg['webhookSecret'];
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/webhookSecret/i);
  });

  it('throws FatalError when webhookSecret is empty string', () => {
    expect(() => validateConfig(validConfig({ webhookSecret: '' }))).toThrow(FatalError);
  });

  it('throws FatalError when webhookSecret is a number', () => {
    expect(() => validateConfig(validConfig({ webhookSecret: 123 }))).toThrow(FatalError);
  });

  // --- kiroPath validation ---

  it('throws FatalError when kiroPath is missing', () => {
    const cfg = validConfig();
    delete cfg['kiroPath'];
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/kiroPath/i);
  });

  it('throws FatalError when kiroPath is empty string', () => {
    expect(() => validateConfig(validConfig({ kiroPath: '' }))).toThrow(FatalError);
  });

  it('throws FatalError when kiroPath points to a non-existent file', () => {
    expect(() => validateConfig(validConfig({ kiroPath: '/no/such/file' }))).toThrow(FatalError);
    expect(() => validateConfig(validConfig({ kiroPath: '/no/such/file' }))).toThrow(/kiroPath/i);
  });

  it('throws FatalError when kiroPath points to a non-executable file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-config-'));
    const filePath = path.join(dir, 'not-exec');
    fs.writeFileSync(filePath, 'data');
    fs.chmodSync(filePath, 0o644);
    tempFiles.push(dir);
    expect(() => validateConfig(validConfig({ kiroPath: filePath }))).toThrow(FatalError);
  });

  // --- repos validation ---

  it('throws FatalError when repos is missing', () => {
    const cfg = validConfig();
    delete cfg['repos'];
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/repos/i);
  });

  it('throws FatalError when repos is not an array', () => {
    expect(() => validateConfig(validConfig({ repos: 'bad' }))).toThrow(FatalError);
  });

  it('throws FatalError when a repo has empty owner', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: '', name: 'repo' }] }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: '', name: 'repo' }] }))
    ).toThrow(/owner/i);
  });

  it('throws FatalError when a repo has empty name', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: 'org', name: '' }] }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: 'org', name: '' }] }))
    ).toThrow(/name/i);
  });

  it('throws FatalError when a repo is missing owner', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ name: 'repo' }] }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when a repo is missing name', () => {
    expect(() =>
      validateConfig(validConfig({ repos: [{ owner: 'org' }] }))
    ).toThrow(FatalError);
  });

  // --- cron validation ---

  it('throws FatalError when cron is missing', () => {
    const cfg = validConfig();
    delete cfg['cron'];
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/cron/i);
  });

  it('throws FatalError when cron is not an array', () => {
    expect(() => validateConfig(validConfig({ cron: 'bad' }))).toThrow(FatalError);
  });

  it('throws FatalError when a cron entry has empty name', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: '', schedule: '* * * * *', repo: 'myorg/myrepo', promptFile: '/p.md' }],
      }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: '', schedule: '* * * * *', repo: 'myorg/myrepo', promptFile: '/p.md' }],
      }))
    ).toThrow(/name/i);
  });

  it('throws FatalError when a cron entry has invalid schedule', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: 'not-a-cron', repo: 'myorg/myrepo', promptFile: '/p.md' }],
      }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: 'not-a-cron', repo: 'myorg/myrepo', promptFile: '/p.md' }],
      }))
    ).toThrow(/schedule/i);
  });

  it('throws FatalError when a cron entry repo does not match any repos entry', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: 'unknown/repo', promptFile: '/p.md' }],
      }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: 'unknown/repo', promptFile: '/p.md' }],
      }))
    ).toThrow(/does not match/i);
  });

  it('throws FatalError when a cron entry has empty schedule', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '', repo: 'myorg/myrepo', promptFile: '/p.md' }],
      }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when a cron entry has empty repo', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: '', promptFile: '/p.md' }],
      }))
    ).toThrow(FatalError);
  });

  it('accepts valid 5-field cron expressions', () => {
    const expressions = ['* * * * *', '0 */2 * * *', '30 9 * * 1-5', '0 0 1 * *'];
    for (const schedule of expressions) {
      const cfg = validConfig({
        cron: [{ name: 'job', schedule, repo: 'myorg/myrepo', promptFile: '/p.md' }],
      });
      expect(() => validateConfig(cfg)).not.toThrow();
    }
  });

  it('throws FatalError when a cron entry is missing promptFile', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: 'myorg/myrepo' }],
      }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: 'myorg/myrepo' }],
      }))
    ).toThrow(/promptFile/i);
  });

  it('throws FatalError when a cron entry has an empty promptFile', () => {
    expect(() =>
      validateConfig(validConfig({
        cron: [{ name: 'job', schedule: '* * * * *', repo: 'myorg/myrepo', promptFile: '' }],
      }))
    ).toThrow(FatalError);
  });

  // --- sessionTimeout validation ---

  it('defaults sessionTimeout to 5 min inactivity and 120 min lifetime when omitted', () => {
    const cfg = validConfig();
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.inactivityMinutes).toBe(5);
    expect(result.sessionTimeout.maxLifetimeMinutes).toBe(120);
  });

  it('accepts valid sessionTimeout with both fields', () => {
    const cfg = validConfig({
      sessionTimeout: { inactivityMinutes: 10, maxLifetimeMinutes: 60 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.inactivityMinutes).toBe(10);
    expect(result.sessionTimeout.maxLifetimeMinutes).toBe(60);
  });

  it('accepts sessionTimeout with only inactivityMinutes', () => {
    const cfg = validConfig({
      sessionTimeout: { inactivityMinutes: 3 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.inactivityMinutes).toBe(3);
    expect(result.sessionTimeout.maxLifetimeMinutes).toBe(120);
  });

  it('accepts sessionTimeout with only maxLifetimeMinutes', () => {
    const cfg = validConfig({
      sessionTimeout: { maxLifetimeMinutes: 60 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.inactivityMinutes).toBe(5);
    expect(result.sessionTimeout.maxLifetimeMinutes).toBe(60);
  });

  it('throws FatalError when sessionTimeout is not an object', () => {
    expect(() => validateConfig(validConfig({ sessionTimeout: 'bad' }))).toThrow(FatalError);
    expect(() => validateConfig(validConfig({ sessionTimeout: 'bad' }))).toThrow(/sessionTimeout/i);
  });

  it('throws FatalError when inactivityMinutes is zero', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { inactivityMinutes: 0 } }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { inactivityMinutes: 0 } }))
    ).toThrow(/inactivityMinutes/i);
  });

  it('throws FatalError when inactivityMinutes is negative', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { inactivityMinutes: -1 } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when inactivityMinutes is a float', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { inactivityMinutes: 2.5 } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when inactivityMinutes is a string', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { inactivityMinutes: '5' } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when maxLifetimeMinutes is zero', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { maxLifetimeMinutes: 0 } }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { maxLifetimeMinutes: 0 } }))
    ).toThrow(/maxLifetimeMinutes/i);
  });

  it('throws FatalError when maxLifetimeMinutes is negative', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { maxLifetimeMinutes: -10 } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when maxLifetimeMinutes is a float', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { maxLifetimeMinutes: 1.5 } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when inactivityMinutes exceeds maxLifetimeMinutes', () => {
    expect(() =>
      validateConfig(validConfig({
        sessionTimeout: { inactivityMinutes: 10, maxLifetimeMinutes: 5 },
      }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({
        sessionTimeout: { inactivityMinutes: 10, maxLifetimeMinutes: 5 },
      }))
    ).toThrow(/must not exceed/i);
  });

  it('accepts inactivityMinutes equal to maxLifetimeMinutes', () => {
    const cfg = validConfig({
      sessionTimeout: { inactivityMinutes: 30, maxLifetimeMinutes: 30 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.inactivityMinutes).toBe(30);
    expect(result.sessionTimeout.maxLifetimeMinutes).toBe(30);
  });

  // --- gracePeriodAfterMergeSeconds validation ---

  it('defaults gracePeriodAfterMergeSeconds to 60 when omitted', () => {
    const cfg = validConfig();
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.gracePeriodAfterMergeSeconds).toBe(60);
  });

  it('accepts gracePeriodAfterMergeSeconds of 0', () => {
    const cfg = validConfig({
      sessionTimeout: { gracePeriodAfterMergeSeconds: 0 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.gracePeriodAfterMergeSeconds).toBe(0);
  });

  it('accepts gracePeriodAfterMergeSeconds of 120', () => {
    const cfg = validConfig({
      sessionTimeout: { gracePeriodAfterMergeSeconds: 120 },
    });
    const result = validateConfig(cfg);
    expect(result.sessionTimeout.gracePeriodAfterMergeSeconds).toBe(120);
  });

  it('throws FatalError when gracePeriodAfterMergeSeconds is negative', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { gracePeriodAfterMergeSeconds: -1 } }))
    ).toThrow(FatalError);
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { gracePeriodAfterMergeSeconds: -1 } }))
    ).toThrow(/gracePeriodAfterMergeSeconds/i);
  });

  it('throws FatalError when gracePeriodAfterMergeSeconds is a float', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { gracePeriodAfterMergeSeconds: 1.5 } }))
    ).toThrow(FatalError);
  });

  it('throws FatalError when gracePeriodAfterMergeSeconds is a string', () => {
    expect(() =>
      validateConfig(validConfig({ sessionTimeout: { gracePeriodAfterMergeSeconds: '60' } }))
    ).toThrow(FatalError);
  });

  // --- credentialMode ---

  it('defaults credentialMode to env when omitted', () => {
    const cfg = validConfig();
    const result = validateConfig(cfg);
    expect(result.credentialMode).toBe('env');
  });

  it('accepts credentialMode env', () => {
    const cfg = validConfig({ credentialMode: 'env' });
    const result = validateConfig(cfg);
    expect(result.credentialMode).toBe('env');
  });

  it('accepts credentialMode mcp', () => {
    const cfg = validConfig({ credentialMode: 'mcp' });
    const result = validateConfig(cfg);
    expect(result.credentialMode).toBe('mcp');
  });

  it('throws FatalError when credentialMode is an invalid string', () => {
    expect(() => validateConfig(validConfig({ credentialMode: 'hybrid' }))).toThrow(FatalError);
    expect(() => validateConfig(validConfig({ credentialMode: 'hybrid' }))).toThrow(/credentialMode/);
  });

  it('throws FatalError when credentialMode is a number', () => {
    expect(() => validateConfig(validConfig({ credentialMode: 1 }))).toThrow(FatalError);
  });

  it('throws FatalError when credentialMode is a boolean', () => {
    expect(() => validateConfig(validConfig({ credentialMode: true }))).toThrow(FatalError);
  });

  it('throws FatalError when credentialMode is an empty string', () => {
    expect(() => validateConfig(validConfig({ credentialMode: '' }))).toThrow(FatalError);
  });

  // --- adapter config validation ---

  it('accepts a repo with no adapter field (backward compat)', () => {
    const cfg = validConfig({ repos: [{ owner: 'org', name: 'repo' }] });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.adapter).toBeUndefined();
  });

  it('accepts adapter.type "kiro"', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'kiro' } }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.adapter).toEqual({ type: 'kiro' });
  });

  it('accepts adapter.type "claude-code"', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'claude-code' } }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.adapter).toEqual({ type: 'claude-code' });
  });

  it('accepts adapter.type "claude-code" with model', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'claude-code', model: 'claude-opus-5' } }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.adapter).toEqual({ type: 'claude-code', model: 'claude-opus-5' });
  });

  it('throws FatalError when adapter.type is unknown', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'codex' } }],
    });
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/adapter\.type/);
  });

  it('throws FatalError when adapter.type is missing', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: {} }],
    });
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/adapter\.type/);
  });

  it('throws FatalError when adapter is not an object', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: 'claude-code' }],
    });
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/adapter/);
  });

  it('throws FatalError when adapter.model is empty string', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'claude-code', model: '' } }],
    });
    expect(() => validateConfig(cfg)).toThrow(FatalError);
    expect(() => validateConfig(cfg)).toThrow(/adapter\.model/);
  });

  it('ignores adapter.model for kiro type', () => {
    const cfg = validConfig({
      repos: [{ owner: 'org', name: 'repo', adapter: { type: 'kiro', model: 'some-model' } }],
    });
    const result = validateConfig(cfg);
    expect(result.repos[0]!.adapter).toEqual({ type: 'kiro', model: 'some-model' });
  });
});

// ── Property test for configuration validation (spec task 3.5) ──

describe('property: configuration validation invariants (3.5)', () => {
  // We need a real executable for valid configs; create one per test group
  let executablePath: string;
  let executableDir: string;

  beforeEach(() => {
    executableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prop-config-'));
    executablePath = path.join(executableDir, 'fake-kiro');
    fs.writeFileSync(executablePath, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(executablePath, 0o755);
  });

  afterEach(() => {
    fs.rmSync(executableDir, { recursive: true, force: true });
  });

  it('always throws FatalError for ports outside [1, 65535]', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ max: 0 }),
          fc.integer({ min: 65536 }),
        ),
        (port) => {
          const cfg = {
            port,
            webhookSecret: 'secret',
            kiroPath: executablePath,
            repos: [{ owner: 'org', name: 'repo' }],
            cron: [],
          };
          expect(() => validateConfig(cfg)).toThrow(FatalError);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('always throws FatalError for empty webhookSecret', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }),
        (port) => {
          const cfg = {
            port,
            webhookSecret: '',
            kiroPath: executablePath,
            repos: [{ owner: 'org', name: 'repo' }],
            cron: [],
          };
          expect(() => validateConfig(cfg)).toThrow(FatalError);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('always throws FatalError when any repo has empty owner', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 30 }),
        (name) => {
          const cfg = {
            port: 3000,
            webhookSecret: 'secret',
            kiroPath: executablePath,
            repos: [{ owner: '', name }],
            cron: [],
          };
          expect(() => validateConfig(cfg)).toThrow(FatalError);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('always throws FatalError when any repo has empty name', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 30 }),
        (owner) => {
          const cfg = {
            port: 3000,
            webhookSecret: 'secret',
            kiroPath: executablePath,
            repos: [{ owner, name: '' }],
            cron: [],
          };
          expect(() => validateConfig(cfg)).toThrow(FatalError);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('always succeeds for valid port, non-empty secret, and non-empty repo owner/name', () => {
    fc.assert(
      fc.property(
        // 3100 is the default controlPort; validateConfig rejects an equal port.
        fc.integer({ min: 1, max: 65535 }).filter((p) => p !== 3100),
        fc.string({ minLength: 1, maxLength: 50 }),
        fc.string({ minLength: 1, maxLength: 30 }),
        fc.string({ minLength: 1, maxLength: 30 }),
        (port, secret, owner, name) => {
          const cfg = {
            port,
            webhookSecret: secret,
            kiroPath: executablePath,
            repos: [{ owner, name }],
            cron: [],
          };
          expect(() => validateConfig(cfg)).not.toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });
});
