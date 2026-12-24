/**
 * Build-output cleanup (continuous-mode-papercuts-w3 task 4.1, design C3).
 *
 * A finished session's clone keeps its `target/` and `node_modules/`, which can be 10 to 22 GiB
 * each. This module deletes those two directories under a clone's worktree path. It is
 * asynchronous so a large delete never blocks the daemon's event loop, and it never uses
 * `fs.rmSync`. The session manager calls it at each session end path (task 5 and 6); this
 * module only provides the function.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Logger } from './log.js';
import { isStrictChild as defaultIsStrictChild } from './reaper.js';

export const BUILD_OUTPUT_DIRS: readonly string[] = ['target', 'node_modules'];

export interface BuildCleanupDeps {
  worktreePath: string;
  agentRunsDir: string;
  log: Logger;
  /** Defaults to `isStrictChild` from `src/reaper.ts`; injectable for tests. */
  isStrictChild?: (target: string, resolvedParent: string) => boolean;
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Delete `target/` and `node_modules/` directly under `worktreePath`. Returns the directories
 * that were deleted. Each directory is checked against the realpath of `agentRunsDir`, so a
 * symlink that escapes it is left alone. A failure on one directory is logged and does not stop
 * the other one.
 */
export async function cleanBuildOutputs(deps: BuildCleanupDeps): Promise<string[]> {
  const { worktreePath, agentRunsDir, log } = deps;
  const isChild = deps.isStrictChild ?? defaultIsStrictChild;

  let resolvedParent: string;
  try {
    resolvedParent = await fs.promises.realpath(agentRunsDir);
  } catch (err: unknown) {
    log.error('build cleanup skipped: agent-runs directory cannot be resolved', {
      agentRunsDir,
      error: errorMessage(err),
    });
    return [];
  }

  const deleted: string[] = [];
  for (const name of BUILD_OUTPUT_DIRS) {
    const dir = path.join(worktreePath, name);

    try {
      await fs.promises.lstat(dir);
    } catch (err: unknown) {
      // A directory that does not exist has nothing to clean: skip it without a log line.
      if (errorCode(err) !== 'ENOENT') {
        log.error('build cleanup: cannot stat directory', { dir, error: errorMessage(err) });
      }
      continue;
    }

    try {
      if (!isChild(dir, resolvedParent)) {
        log.error('build cleanup refused: path escapes the agent-runs directory', { dir });
        continue;
      }
      await fs.promises.rm(dir, { recursive: true, force: true });
      deleted.push(dir);
    } catch (err: unknown) {
      log.error('build cleanup failed', { dir, error: errorMessage(err) });
    }
  }
  return deleted;
}
