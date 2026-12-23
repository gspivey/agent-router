/**
 * The opencode adapter: an AgentAdapter whose spawn() returns a new
 * Opencode_Client per session. Each client holds one session's id and one
 * process group, so the adapter never stores a client itself.
 */
import type { AgentAdapter, AdapterCapabilities, InstallHooksOpts, SpawnOpts } from '../agent-adapter.js';
import type { ACPClient } from '../acp.js';
import type { Logger } from '../log.js';
import { createOpencodeClient } from './opencode-client.js';

export interface OpencodeAdapterDeps {
  log: Logger;
  model: string;
  gateCommand: string[];
}

export function createOpencodeAdapter(deps: OpencodeAdapterDeps): AgentAdapter {
  return {
    name: 'opencode',

    capabilities(): AdapterCapabilities {
      return { events: [], perToolMatching: false };
    },

    spawn(opts: SpawnOpts): ACPClient {
      const env: Record<string, string> = opts.env ?? {};
      // The session worktree, never the daemon's cwd: with bash and edit allowed,
      // the agent must not be able to edit the daemon's own checkout.
      const workdir = env['WORKDIR'];
      if (workdir === undefined || workdir.length === 0) {
        throw new Error('opencode adapter requires WORKDIR in the spawn environment');
      }
      return createOpencodeClient({
        gateCommand: deps.gateCommand,
        model: deps.model,
        env,
        log: deps.log,
        workdir,
      });
    },

    async installHooks(_opts: InstallHooksOpts): Promise<void> {
      deps.log.info('OpencodeAdapter.installHooks: hooks are not supported by the opencode adapter');
    },

    async uninstallHooks(): Promise<void> {
      // Nothing was installed, so there is nothing to remove.
    },
  };
}
