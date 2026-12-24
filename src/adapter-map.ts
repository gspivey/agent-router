/**
 * Per-repo adapter selection. buildAdapterMap lives here (not in src/index.ts)
 * because src/index.ts runs main() on import, so no test could reach it there.
 */
import type { AgentAdapter } from './agent-adapter.js';
import type { RepoConfig } from './config.js';
import type { Logger } from './log.js';
import { createClaudeCodeAdapter } from './adapters/claude-code.js';
import { createOpencodeAdapter } from './adapters/opencode-adapter.js';

/**
 * Pick the adapter that rebuilds a resumed session, given the `meta.adapter`
 * name recorded when the session was created (Requirements 4.6, 4.7).
 * The repo's current entry wins when its name matches; `opencode` is rebuilt
 * only while the repo still selects it, and any other name throws.
 */
export function resolveAdapterByName(
  adapterName: string,
  repoAdapter: AgentAdapter | undefined,
  defaultAdapter: AgentAdapter,
  log: Logger,
  sessionId: string,
): AgentAdapter {
  if (repoAdapter !== undefined && repoAdapter.name === adapterName) {
    return repoAdapter;
  }
  if (adapterName === 'kiro') {
    return defaultAdapter;
  }
  if (adapterName === 'claude-code') {
    if (repoAdapter?.name !== 'claude-code') {
      log.warn('resumed claude-code session rebuilt with the default model', { sessionId });
    }
    return createClaudeCodeAdapter({ log });
  }
  throw new Error(`adapter "${adapterName}" cannot be rebuilt`);
}

/**
 * Refuse a session that would run under useWorkerUid on an adapter with no
 * uid-drop path (Requirements 3.10). Kiro is the only adapter that supports it.
 */
export function refuseWorkerUid(
  adapter: AgentAdapter,
  useWorkerUid: boolean,
  repo: string | undefined,
  log: Logger,
): void {
  if (!useWorkerUid) return;
  if (adapter.name !== 'claude-code' && adapter.name !== 'opencode') return;
  log.error(`useWorkerUid not supported for ${adapter.name} adapter — refusing session`, { repo });
  throw new Error(`useWorkerUid not supported for ${adapter.name} adapter`);
}

export function buildAdapterMap(
  repos: RepoConfig[],
  defaultAdapter: AgentAdapter,
  log: Logger,
): Map<string, AgentAdapter> {
  const adapters = new Map<string, AgentAdapter>();
  for (const repo of repos) {
    const slug = `${repo.owner}/${repo.name}`;
    if (!repo.adapter || repo.adapter.type === 'kiro') {
      adapters.set(slug, defaultAdapter);
    } else if (repo.adapter.type === 'claude-code') {
      const deps: { log: Logger; model?: string } = { log };
      if (repo.adapter.model !== undefined) {
        deps.model = repo.adapter.model;
      }
      adapters.set(slug, createClaudeCodeAdapter(deps));
    } else if (repo.adapter.type === 'opencode') {
      // validateConfig already requires both fields for an opencode repo.
      const model = repo.adapter.model ?? '';
      const gateCommand = repo.adapter.gateCommand ?? [];
      adapters.set(slug, createOpencodeAdapter({ log, model, gateCommand }));
    }
  }
  return adapters;
}
