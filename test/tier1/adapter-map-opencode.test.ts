/**
 * Tier 1 tests: buildAdapterMap in src/adapter-map.ts with the opencode branch,
 * and the createOpencodeAdapter contract it stores (Requirements 3.6-3.9).
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAdapterMap } from '../../src/adapter-map.js';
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
