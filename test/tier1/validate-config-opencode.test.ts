/**
 * Tier 1 tests: validateConfig accepts the opencode adapter type and rejects
 * malformed opencode settings with the exact messages of Requirements 3.2-3.5.
 */
import { describe, it, expect } from 'vitest';
import { validateConfig } from '../../src/config.js';
import { FatalError } from '../../src/errors.js';

function validConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    port: 3000,
    webhookSecret: 'test-secret',
    kiroPath: '/bin/true',
    rateLimit: { perPRSeconds: 60 },
    repos: [{ owner: 'myorg', name: 'myrepo' }],
    cron: [],
    ...overrides,
  };
}

function opencodeRepo(adapter: Record<string, unknown>): Record<string, unknown> {
  return { owner: 'myorg', name: 'myrepo', adapter: { type: 'opencode', ...adapter } };
}

function expectFatal(fn: () => unknown, message: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FatalError);
  expect((caught as FatalError).message).toBe(message);
}

const GATE = ['flock', 'gate.lock'];

describe('validateConfig: opencode adapter', () => {
  it('accepts a valid opencode repo and keeps model and gateCommand', () => {
    const result = validateConfig(
      validConfig({ repos: [opencodeRepo({ model: 'local/qwen', gateCommand: GATE })] })
    );
    expect(result.repos[0]?.adapter).toEqual({
      type: 'opencode',
      model: 'local/qwen',
      gateCommand: GATE,
    });
  });

  it('rejects an opencode repo with no model key (Requirement 3.2)', () => {
    expectFatal(
      () => validateConfig(validConfig({ repos: [opencodeRepo({ gateCommand: GATE })] })),
      'Invalid "repos[0].adapter.model": required for the opencode adapter'
    );
  });

  it('rejects an empty model string with the existing check, for opencode (Requirement 3.2)', () => {
    expectFatal(
      () => validateConfig(validConfig({ repos: [opencodeRepo({ model: '', gateCommand: GATE })] })),
      'Invalid "repos[0].adapter.model": must be a non-empty string'
    );
  });

  it('rejects an empty model string for kiro too, because that check runs first (Requirement 3.2)', () => {
    expectFatal(
      () => validateConfig(validConfig({ repos: [{ owner: 'o', name: 'r', adapter: { type: 'kiro', model: '' } }] })),
      'Invalid "repos[0].adapter.model": must be a non-empty string'
    );
  });

  const badGateCommands: Array<[string, unknown]> = [
    ['no gateCommand key', undefined],
    ['an empty array', []],
    ['an array with an empty string', ['flock', '']],
    ['a non-array string', 'flock'],
    ['an array with a non-string', ['flock', 1]],
  ];
  for (const [label, gateCommand] of badGateCommands) {
    it(`rejects an opencode repo with ${label} (Requirement 3.3)`, () => {
      const adapter: Record<string, unknown> = { model: 'local/qwen' };
      if (gateCommand !== undefined) adapter['gateCommand'] = gateCommand;
      expectFatal(
        () => validateConfig(validConfig({ repos: [opencodeRepo(adapter)] })),
        'Invalid "repos[0].adapter.gateCommand": must be a non-empty array of non-empty strings'
      );
    });
  }

  it('refuses useWorkerUid true when an opencode repo is configured (Requirement 3.4)', () => {
    expectFatal(
      () =>
        validateConfig(
          validConfig({
            useWorkerUid: true,
            repos: [{ owner: 'o', name: 'kiro-repo' }, opencodeRepo({ model: 'local/qwen', gateCommand: GATE })],
          })
        ),
      'Invalid "useWorkerUid": the opencode adapter (repos[1]) does not support useWorkerUid'
    );
  });

  it('accepts useWorkerUid false with an opencode repo (Requirement 3.4)', () => {
    expect(() =>
      validateConfig(
        validConfig({
          useWorkerUid: false,
          repos: [opencodeRepo({ model: 'local/qwen', gateCommand: GATE })],
        })
      )
    ).not.toThrow();
  });

  it('accepts useWorkerUid true with no opencode repo (Requirement 3.4)', () => {
    expect(() =>
      validateConfig(validConfig({ useWorkerUid: true, repos: [{ owner: 'o', name: 'r', adapter: { type: 'claude-code' } }] }))
    ).not.toThrow();
  });

  it('names all three types in the unknown-type message (Requirement 3.5)', () => {
    expectFatal(
      () => validateConfig(validConfig({ repos: [{ owner: 'o', name: 'r', adapter: { type: 'codex' } }] })),
      'Invalid "repos[0].adapter.type": must be "kiro", "claude-code" or "opencode", got "codex"'
    );
  });
});
