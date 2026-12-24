/**
 * Tier 1 tests for `cleanBuildOutputs` (continuous-mode-papercuts-w3 task 4.1, design C3).
 *
 * Real temporary directories, no network, no agent. A property test checks that a clone's
 * build directories are removed only when they are real directories inside the agent-runs
 * directory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { BUILD_OUTPUT_DIRS, cleanBuildOutputs } from '../../src/build-cleanup.js';
import type { Logger } from '../../src/log.js';

interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  fields?: Record<string, unknown>;
}

function makeLogger(): { log: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const make = (): Logger => ({
    debug: (msg, fields) => entries.push({ level: 'debug', msg, ...(fields ? { fields } : {}) }),
    info: (msg, fields) => entries.push({ level: 'info', msg, ...(fields ? { fields } : {}) }),
    warn: (msg, fields) => entries.push({ level: 'warn', msg, ...(fields ? { fields } : {}) }),
    error: (msg, fields) => entries.push({ level: 'error', msg, ...(fields ? { fields } : {}) }),
    child: () => make(),
  });
  return { log: make(), entries };
}

/** Create a directory with one file inside, so a deletion is observable. */
function makeBuildDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifact.bin'), 'build output');
}

describe('BUILD_OUTPUT_DIRS', () => {
  it('names target and node_modules', () => {
    expect([...BUILD_OUTPUT_DIRS]).toEqual(['target', 'node_modules']);
  });
});

describe('cleanBuildOutputs', () => {
  let root: string;
  let agentRuns: string;
  let clone: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-cleanup-'));
    agentRuns = path.join(root, 'agent-runs');
    clone = path.join(agentRuns, '20261224-000000-repo');
    fs.mkdirSync(clone, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('testCleanBuildOutputsDeletesBoth', async () => {
    makeBuildDir(path.join(clone, 'target'));
    makeBuildDir(path.join(clone, 'node_modules'));
    const { log, entries } = makeLogger();

    const deleted = await cleanBuildOutputs({ worktreePath: clone, agentRunsDir: agentRuns, log });

    expect(deleted.sort()).toEqual([path.join(clone, 'node_modules'), path.join(clone, 'target')].sort());
    expect(fs.existsSync(path.join(clone, 'target'))).toBe(false);
    expect(fs.existsSync(path.join(clone, 'node_modules'))).toBe(false);
    expect(entries.filter((e) => e.level === 'error' || e.level === 'warn')).toEqual([]);
    // The clone itself is kept: only build output is removed.
    expect(fs.existsSync(clone)).toBe(true);
  });

  it('testCleanBuildOutputsSkipsMissingQuietly', async () => {
    makeBuildDir(path.join(clone, 'node_modules'));
    const { log, entries } = makeLogger();

    const deleted = await cleanBuildOutputs({ worktreePath: clone, agentRunsDir: agentRuns, log });

    expect(deleted).toEqual([path.join(clone, 'node_modules')]);
    expect(fs.existsSync(path.join(clone, 'node_modules'))).toBe(false);
    // A missing target/ is skipped without a log line (Requirement 2.4).
    expect(entries).toEqual([]);
  });

  it('testCleanBuildOutputsRefusesSymlinkEscape', async () => {
    const outside = path.join(root, 'outside');
    makeBuildDir(outside);
    fs.symlinkSync(outside, path.join(clone, 'target'));
    makeBuildDir(path.join(clone, 'node_modules'));
    const { log, entries } = makeLogger();

    const deleted = await cleanBuildOutputs({ worktreePath: clone, agentRunsDir: agentRuns, log });

    // The symlink's target is outside the agent-runs directory: nothing there is removed.
    expect(fs.existsSync(path.join(outside, 'artifact.bin'))).toBe(true);
    expect(fs.existsSync(path.join(clone, 'target'))).toBe(true);
    // The other directory is still processed.
    expect(deleted).toEqual([path.join(clone, 'node_modules')]);
    expect(fs.existsSync(path.join(clone, 'node_modules'))).toBe(false);
    const violations = entries.filter((e) => e.level === 'error');
    expect(violations).toHaveLength(1);
    expect(violations[0]?.msg).toContain('refused');
    expect(violations[0]?.fields).toEqual({ dir: path.join(clone, 'target') });
  });

  it('testCleanBuildOutputsAllowsSymlinkedAgentRunsDir', async () => {
    // ~/agent-runs may be a symlink to another disk: the guard compares against its realpath.
    const realRuns = path.join(root, 'other-disk', 'agent-runs');
    const realClone = path.join(realRuns, '20261224-000000-repo');
    fs.mkdirSync(realClone, { recursive: true });
    const linkedRuns = path.join(root, 'linked-agent-runs');
    fs.symlinkSync(realRuns, linkedRuns);
    makeBuildDir(path.join(realClone, 'target'));
    makeBuildDir(path.join(realClone, 'node_modules'));
    const { log, entries } = makeLogger();

    const deleted = await cleanBuildOutputs({
      worktreePath: path.join(linkedRuns, '20261224-000000-repo'),
      agentRunsDir: linkedRuns,
      log,
    });

    expect(deleted).toHaveLength(2);
    expect(fs.existsSync(path.join(realClone, 'target'))).toBe(false);
    expect(fs.existsSync(path.join(realClone, 'node_modules'))).toBe(false);
    expect(entries.filter((e) => e.level === 'error')).toEqual([]);
  });

  it('testCleanBuildOutputsLogsIsStrictChildThrow', async () => {
    makeBuildDir(path.join(clone, 'target'));
    makeBuildDir(path.join(clone, 'node_modules'));
    const { log, entries } = makeLogger();
    const isStrictChild = (target: string): boolean => {
      if (target.endsWith(`${path.sep}target`)) {
        throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      }
      return true;
    };

    const deleted = await cleanBuildOutputs({
      worktreePath: clone,
      agentRunsDir: agentRuns,
      log,
      isStrictChild,
    });

    // The throw is logged with the path, and node_modules/ is still processed.
    expect(deleted).toEqual([path.join(clone, 'node_modules')]);
    expect(fs.existsSync(path.join(clone, 'target'))).toBe(true);
    const errors = entries.filter((e) => e.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({ dir: path.join(clone, 'target') });
  });

  it('deletes nothing and logs when the agent-runs directory cannot be resolved', async () => {
    makeBuildDir(path.join(clone, 'target'));
    const { log, entries } = makeLogger();

    const deleted = await cleanBuildOutputs({
      worktreePath: clone,
      agentRunsDir: path.join(root, 'does-not-exist'),
      log,
    });

    expect(deleted).toEqual([]);
    expect(fs.existsSync(path.join(clone, 'target', 'artifact.bin'))).toBe(true);
    expect(entries.filter((e) => e.level === 'error')).toHaveLength(1);
  });

  it('testPropertyCleanupConfinement', async () => {
    // Each build directory is absent, a real directory inside the agent-runs directory, or a
    // symlink to a directory outside it. Only the real directories may be removed.
    type Layout = 'absent' | 'real' | 'outside';
    const layoutArb = fc.constantFrom<Layout>('absent', 'real', 'outside');

    await fc.assert(
      fc.asyncProperty(layoutArb, layoutArb, async (targetLayout, modulesLayout) => {
        const iterRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'build-cleanup-prop-'));
        try {
          const runs = path.join(iterRoot, 'agent-runs');
          const wt = path.join(runs, 'clone');
          fs.mkdirSync(wt, { recursive: true });
          const outside = path.join(iterRoot, 'outside');
          makeBuildDir(outside);

          const expectedDeleted: string[] = [];
          const apply = (name: string, layout: Layout): void => {
            const dir = path.join(wt, name);
            if (layout === 'real') {
              makeBuildDir(dir);
              expectedDeleted.push(dir);
            } else if (layout === 'outside') {
              fs.symlinkSync(outside, dir);
            }
          };
          apply('target', targetLayout);
          apply('node_modules', modulesLayout);

          const { log } = makeLogger();
          const deleted = await cleanBuildOutputs({ worktreePath: wt, agentRunsDir: runs, log });

          expect([...deleted].sort()).toEqual([...expectedDeleted].sort());
          for (const dir of expectedDeleted) {
            expect(fs.existsSync(dir)).toBe(false);
          }
          // Nothing outside the agent-runs directory is ever removed.
          expect(fs.existsSync(path.join(outside, 'artifact.bin'))).toBe(true);
        } finally {
          fs.rmSync(iterRoot, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 },
    );
  });
});
