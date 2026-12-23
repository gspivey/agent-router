/**
 * Tier 1 tests: buildAdapterMap in src/adapter-map.ts with the opencode branch,
 * and the createOpencodeAdapter contract it stores (Requirements 3.6-3.9).
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAdapterMap, refuseWorkerUid, resolveAdapterByName } from '../../src/adapter-map.js';
import type { AgentAdapter } from '../../src/agent-adapter.js';
import type { RepoConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import type { Logger } from '../../src/log.js';

const silentLog: Logger = createLogger({ level: 'error', output: () => {} });

const defaultAdapter: AgentAdapter = {
  name: 'kiro',
  capabilities: () => ({ events: [], perToolMatching: false }),
  spawn: () => {
    throw new Error('default adapter is not spawned in this test');
  },
  installHooks: async () => {},
  uninstallHooks: async () => {},
};

const repos: RepoConfig[] = [
  { owner: 'org', name: 'plain' },
  { owner: 'org', name: 'claude', adapter: { type: 'claude-code' } },
  {
    owner: 'org',
    name: 'local',
    adapter: { type: 'opencode', model: 'local/qwen', gateCommand: ['flock', 'gate.lock'] },
  },
];

function adapterFor(map: Map<string, AgentAdapter>, slug: string): AgentAdapter {
  const adapter = map.get(slug);
  if (adapter === undefined) throw new Error(`no adapter for ${slug}`);
  return adapter;
}

describe('buildAdapterMap with an opencode repo', () => {
  const map = buildAdapterMap(repos, defaultAdapter, silentLog);

  it('keys the map by owner/name for all three repos', () => {
    expect([...map.keys()].sort()).toEqual(['org/claude', 'org/local', 'org/plain']);
  });

  it('keeps the default adapter for a repo with no adapter entry', () => {
    expect(adapterFor(map, 'org/plain')).toBe(defaultAdapter);
  });

  it('stores a claude-code adapter and an opencode adapter under their names', () => {
    expect(adapterFor(map, 'org/claude').name).toBe('claude-code');
    expect(adapterFor(map, 'org/local').name).toBe('opencode');
  });

  describe('the stored opencode adapter', () => {
    const adapter = adapterFor(map, 'org/local');
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-adapter-map-'));
    afterAll(() => {
      fs.rmSync(workdir, { recursive: true, force: true });
    });

    it('returns a new client object on each spawn', () => {
      const first = adapter.spawn({ sessionId: 's', env: { WORKDIR: workdir } });
      const second = adapter.spawn({ sessionId: 's', env: { WORKDIR: workdir } });
      expect(first).not.toBe(second);
    });

    it('refuses to spawn without a non-empty WORKDIR and starts no process', () => {
      expect(() => adapter.spawn({ sessionId: 's', env: {} })).toThrow(
        'opencode adapter requires WORKDIR in the spawn environment'
      );
      expect(() => adapter.spawn({ sessionId: 's', env: { WORKDIR: '' } })).toThrow(
        'opencode adapter requires WORKDIR in the spawn environment'
      );
      expect(() => adapter.spawn({ sessionId: 's' })).toThrow(
        'opencode adapter requires WORKDIR in the spawn environment'
      );
    });

    it('reports no capabilities', () => {
      expect(adapter.capabilities()).toEqual({ events: [], perToolMatching: false });
    });

    it('resolves installHooks and uninstallHooks', async () => {
      await expect(
        adapter.installHooks({ sessionId: 's', daemonUrl: 'http://127.0.0.1:3000', bearerToken: 't' })
      ).resolves.toBeUndefined();
      await expect(adapter.uninstallHooks({ sessionId: 's' })).resolves.toBeUndefined();
    });
  });
});

function namedAdapter(name: string): AgentAdapter {
  return {
    name,
    capabilities: () => ({ events: [], perToolMatching: false }),
    spawn: () => {
      throw new Error(`${name} adapter is not spawned in this test`);
    },
    installHooks: async () => {},
    uninstallHooks: async () => {},
  };
}

/** A logger that records every emitted line, so warnings and errors can be asserted. */
function recordingLog(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  return { log: createLogger({ level: 'debug', output: (line) => { lines.push(line); } }), lines };
}

describe('resolveAdapterByName (task 6.2, Requirements 4.6-4.7)', () => {
  const kiroDefault = namedAdapter('kiro');

  it('returns the repo adapter when its name matches', () => {
    const repoOpencode = namedAdapter('opencode');
    const { log } = recordingLog();
    expect(resolveAdapterByName('opencode', repoOpencode, kiroDefault, log, 's1')).toBe(repoOpencode);
  });

  it('returns the default adapter for kiro', () => {
    const { log } = recordingLog();
    expect(resolveAdapterByName('kiro', undefined, kiroDefault, log, 's1')).toBe(kiroDefault);
    expect(resolveAdapterByName('kiro', namedAdapter('claude-code'), kiroDefault, log, 's1')).toBe(kiroDefault);
  });

  it('rebuilds claude-code with the default model and logs the warning with the session id', () => {
    const { log, lines } = recordingLog();
    const adapter = resolveAdapterByName('claude-code', undefined, kiroDefault, log, 'sess-cc');
    expect(adapter.name).toBe('claude-code');
    const warning = lines.find((l) => l.includes('resumed claude-code session rebuilt with the default model'));
    expect(warning).toBeDefined();
    expect(warning).toContain('sess-cc');
  });

  it('rebuilds claude-code without the warning when the repo entry is already claude-code', () => {
    const { log, lines } = recordingLog();
    const adapter = resolveAdapterByName('claude-code', namedAdapter('claude-code'), kiroDefault, log, 'sess-cc');
    expect(adapter.name).toBe('claude-code');
    expect(lines.some((l) => l.includes('rebuilt with the default model'))).toBe(false);
  });

  it('throws when opencode is no longer selected by the repo', () => {
    const { log } = recordingLog();
    expect(() => resolveAdapterByName('opencode', undefined, kiroDefault, log, 's1')).toThrow(
      'adapter "opencode" cannot be rebuilt',
    );
    expect(() => resolveAdapterByName('opencode', namedAdapter('kiro'), kiroDefault, log, 's1')).toThrow(
      'adapter "opencode" cannot be rebuilt',
    );
  });

  it('throws for an unknown adapter name', () => {
    const { log } = recordingLog();
    expect(() => resolveAdapterByName('mystery', undefined, kiroDefault, log, 's1')).toThrow(
      'adapter "mystery" cannot be rebuilt',
    );
  });
});

describe('refuseWorkerUid (task 6.3, Requirement 3.10)', () => {
  it('refuses an opencode adapter under useWorkerUid, logging an error', () => {
    const { log, lines } = recordingLog();
    expect(() => refuseWorkerUid(namedAdapter('opencode'), true, 'org/local', log)).toThrow(
      'useWorkerUid not supported for opencode adapter',
    );
    const error = lines.find((l) => l.includes('useWorkerUid not supported for opencode adapter'));
    expect(error).toBeDefined();
    expect(error).toContain('org/local');
  });

  it('keeps the existing refusal for a claude-code adapter under useWorkerUid', () => {
    const { log } = recordingLog();
    expect(() => refuseWorkerUid(namedAdapter('claude-code'), true, 'org/claude', log)).toThrow(
      'useWorkerUid not supported for claude-code adapter',
    );
  });

  it('allows any adapter when useWorkerUid is false', () => {
    const { log } = recordingLog();
    expect(() => refuseWorkerUid(namedAdapter('opencode'), false, 'org/local', log)).not.toThrow();
    expect(() => refuseWorkerUid(namedAdapter('claude-code'), false, 'org/claude', log)).not.toThrow();
    expect(() => refuseWorkerUid(namedAdapter('kiro'), false, undefined, log)).not.toThrow();
  });

  it('allows a kiro adapter under useWorkerUid', () => {
    const { log } = recordingLog();
    expect(() => refuseWorkerUid(namedAdapter('kiro'), true, undefined, log)).not.toThrow();
  });
});
