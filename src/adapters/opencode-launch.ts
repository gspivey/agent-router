/**
 * Opencode launch builder (continuous-mode-papercuts-w4, item 163 / task 2.1).
 *
 * Spec: .kiro/specs/continuous-mode-papercuts-w4/ · requirements 2.1–2.3,
 * "Command line and environment" (binding), design C2.
 *
 * `buildOpencodeLaunch` is pure: it returns the file, argv and environment for
 * one `opencode run --format json` prompt process. It never spawns anything;
 * `createOpencodeClient` (task 3.x) runs the result in its own process group.
 */
import type { McpServerEntry } from '../acp.js';

/** Environment variable that carries the per-process opencode config. */
export const OPENCODE_CONFIG_CONTENT = 'OPENCODE_CONFIG_CONTENT';

/** Tools opencode may use without asking. */
const ALLOWED_TOOLS = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'todowrite',
  'external_directory',
] as const;

/** Tools opencode may never use in a session. */
const DENIED_TOOLS = [
  'question',
  'task',
  'webfetch',
  'websearch',
  'doom_loop',
  'lsp',
  'skill',
] as const;

export interface OpencodeLaunchInput {
  /** Argv prefix placed in front of `opencode`, e.g. `["flock", "gate.lock"]`. */
  gateCommand: string[];
  model: string;
  prompt: string;
  /** Session id for `--session`; omitted for the first process of a session. */
  sessionId?: string;
  /** Base environment (the spawn environment, including `WORKDIR`). */
  env: Record<string, string>;
  mcpServers: McpServerEntry[];
}

export interface OpencodeLaunch {
  file: string;
  args: string[];
  env: Record<string, string>;
}

interface OpencodeMcpLocal {
  type: 'local';
  command: string[];
  environment: Record<string, string>;
  enabled: true;
}

interface OpencodeConfigContent {
  permission: Record<string, 'allow' | 'deny'>;
  mcp?: Record<string, OpencodeMcpLocal>;
}

function permissionMap(): Record<string, 'allow' | 'deny'> {
  const permission: Record<string, 'allow' | 'deny'> = {};
  for (const tool of ALLOWED_TOOLS) permission[tool] = 'allow';
  for (const tool of DENIED_TOOLS) permission[tool] = 'deny';
  return permission;
}

function mcpEntry(server: McpServerEntry): OpencodeMcpLocal {
  const environment: Record<string, string> = {};
  for (const pair of server.env) environment[pair.name] = pair.value;
  return {
    type: 'local',
    command: [server.command, ...server.args],
    environment,
    enabled: true,
  };
}

export function buildOpencodeLaunch(input: OpencodeLaunchInput): OpencodeLaunch {
  const [file, ...prefix] = input.gateCommand;
  if (file === undefined) {
    throw new Error('opencode gateCommand must not be empty');
  }

  const config: OpencodeConfigContent = { permission: permissionMap() };
  if (input.mcpServers.length > 0) {
    const mcp: Record<string, OpencodeMcpLocal> = {};
    for (const server of input.mcpServers) mcp[server.name] = mcpEntry(server);
    config.mcp = mcp;
  }

  const args = [
    ...prefix,
    'opencode',
    'run',
    '--format',
    'json',
    '--model',
    input.model,
    ...(input.sessionId ? ['--session', input.sessionId] : []),
    // Keeps a prompt that starts with `-` from being read as an option.
    '--',
    input.prompt,
  ];

  return {
    file,
    args,
    env: { ...input.env, [OPENCODE_CONFIG_CONTENT]: JSON.stringify(config) },
  };
}
