/**
 * Tier 1 tests: the green-PR state and the persisted `green_pr_injected` flag (papercuts W1
 * tasks 13.1 and 13.2, Requirements 4.1, 4.4, 4.8).
 *
 * `checkGreenPRs` is private to createSessionManager and nothing calls it until task 14.1, so
 * these tests exercise the exported `isSessionGreen` that it delegates to, with a fake
 * GitHubClient and a spy logger. The flag round-trips through a real meta.json via
 * createSessionFiles.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { isSessionGreen, isChecksGreen } from '../../src/session-mgr.js';
import { createSessionFiles, type SessionFiles, type SessionMeta } from '../../src/session-files.js';
import type { GitHubClient, CheckRunSummary, PullState } from '../../src/github.js';
import type { Logger } from '../../src/log.js';

let rootDir: string;
let sf: SessionFiles;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-green-pr-t1-'));
  sf = createSessionFiles(rootDir);
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type PR = SessionMeta['prs'][number];

function openPR(prNumber: number, extra: Partial<PR> = {}): PR {
  return { repo: 'acme/widgets', pr_number: prNumber, registered_at: 1, ...extra };
}

function run(conclusion: string | null, status: CheckRunSummary['status'] = 'completed'): CheckRunSummary {
  return { id: 1, name: 'ci', status, conclusion };
}

interface FakeGitHub {
  github: GitHubClient;
  getPullState: ReturnType<typeof vi.fn>;
  getCheckRunsForRef: ReturnType<typeof vi.fn>;
}

/**
 * Fake client. `pulls` maps PR number to its PullState; `checks` maps head sha to check runs.
 * A PR number missing from `pulls` makes getPullState throw, like a failed GitHub call.
 */
function fakeGitHub(
  pulls: Record<number, Partial<PullState> & { state: 'open' | 'closed'; headSha: string | null }>,
  checks: Record<string, CheckRunSummary[]>,
): FakeGitHub {
  const getPullState = vi.fn(async (_o: string, _r: string, prNumber: number): Promise<PullState> => {
    const p = pulls[prNumber];
    if (p === undefined) throw new Error(`GitHub 404 for PR ${prNumber}`);
    return { number: prNumber, merged: false, mergeCommitSha: null, ...p };
  });
  const getCheckRunsForRef = vi.fn(async (_o: string, _r: string, ref: string): Promise<CheckRunSummary[]> => {
    return checks[ref] ?? [];
  });
  const github: GitHubClient = {
    getPullState,
    getCheckRunsForRef,
    mergePullRequest: vi.fn(),
    getFileContents: vi.fn(),
  };
  return { github, getPullState, getCheckRunsForRef };
}

function spyLog(): { log: Logger; warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn();
  const log: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => log };
  return { log, warn };
}

// ---------------------------------------------------------------------------
// Task 13.1: persisted flag and the no-PR / flag-set guards
// ---------------------------------------------------------------------------

describe('green-PR flag (task 13.1)', () => {
  it('testGreenPRFlagStartsUnset', () => {
    sf.createSession('s-flag-unset', 'prompt');
    expect(sf.readMeta('s-flag-unset').green_pr_injected).toBeUndefined();
  });

  it('testCheckGreenPRsFalseWithoutRegisteredPRs', async () => {
    const { log } = spyLog();
    const { github, getPullState } = fakeGitHub({}, {});
    await expect(isSessionGreen({ prs: [] }, github, log)).resolves.toBe(false);
    expect(getPullState).not.toHaveBeenCalled();
  });

  it('testCheckGreenPRsFalseWhenFlagSet', async () => {
    const { log } = spyLog();
    const { github, getPullState } = fakeGitHub(
      { 1: { state: 'open', headSha: 'a1' } },
      { a1: [run('success')] },
    );
    // Persist the flag exactly as the injection will, then read it back from meta.json.
    sf.createSession('s-flag-set', 'prompt');
    sf.updateMeta('s-flag-set', { prs: [openPR(1)], green_pr_injected: true });
    const meta = sf.readMeta('s-flag-set');
    expect(meta.green_pr_injected).toBe(true);
    await expect(isSessionGreen(meta, github, log)).resolves.toBe(false);
    expect(getPullState).not.toHaveBeenCalled();
  });

  it('testGreenPRFlagReadsBackAfterReload', () => {
    // A fresh createSessionFiles over the same root sees the persisted flag (restart survival).
    sf.createSession('s-flag-reload', 'prompt');
    sf.updateMeta('s-flag-reload', { green_pr_injected: true });
    const reloaded = createSessionFiles(rootDir).readMeta('s-flag-reload');
    expect(reloaded.green_pr_injected).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Task 13.2: evaluate each registered PR against GitHub
// ---------------------------------------------------------------------------

describe('green-PR evaluation (task 13.2)', () => {
  it('testCheckGreenPRsTrueWhenAllOpenPRsGreen', async () => {
    const { log } = spyLog();
    const { github } = fakeGitHub(
      {
        1: { state: 'open', headSha: 'a1' },
        2: { state: 'open', headSha: 'b2' },
      },
      {
        a1: [run('success'), run('skipped')],
        b2: [run('success')],
      },
    );
    await expect(isSessionGreen({ prs: [openPR(1), openPR(2)] }, github, log)).resolves.toBe(true);
  });

  it('testCheckGreenPRsFalseWhenAnyPRNotGreen', async () => {
    const { log } = spyLog();
    const { github } = fakeGitHub(
      {
        1: { state: 'open', headSha: 'a1' },
        2: { state: 'open', headSha: 'b2' },
      },
      {
        a1: [run('success')],
        b2: [run('failure')],
      },
    );
    await expect(isSessionGreen({ prs: [openPR(1), openPR(2)] }, github, log)).resolves.toBe(false);
  });

  it('testGreenPRBypassZeroChecksNotGreen', async () => {
    const { log } = spyLog();
    const { github } = fakeGitHub({ 1: { state: 'open', headSha: 'a1' } }, { a1: [] });
    expect(isChecksGreen([])).toBe(false);
    await expect(isSessionGreen({ prs: [openPR(1)] }, github, log)).resolves.toBe(false);
  });

  it('testGreenPRBypassCancelledConclusionsNotGreen', async () => {
    const { log } = spyLog();
    for (const conclusion of ['cancelled', 'timed_out', 'action_required', 'stale', 'neutral', null]) {
      const { github } = fakeGitHub(
        { 1: { state: 'open', headSha: 'a1' } },
        { a1: [run('success'), run(conclusion, conclusion === null ? 'in_progress' : 'completed')] },
      );
      await expect(isSessionGreen({ prs: [openPR(1)] }, github, log)).resolves.toBe(false);
    }
  });

  it('testGreenPRBypassClosedPROrNullHeadShaNotGreen', async () => {
    const { log } = spyLog();
    const closed = fakeGitHub({ 1: { state: 'closed', headSha: 'a1' } }, { a1: [run('success')] });
    await expect(isSessionGreen({ prs: [openPR(1)] }, closed.github, log)).resolves.toBe(false);

    const nullSha = fakeGitHub({ 2: { state: 'open', headSha: null } }, {});
    await expect(isSessionGreen({ prs: [openPR(2)] }, nullSha.github, log)).resolves.toBe(false);
    expect(nullSha.getCheckRunsForRef).not.toHaveBeenCalled();
  });

  it('testGreenPRBypassSkipsMergedPR', async () => {
    const { log } = spyLog();
    const { github, getPullState } = fakeGitHub(
      { 2: { state: 'open', headSha: 'b2' } },
      { b2: [run('success')] },
    );
    const prs = [openPR(1, { merged_at: 100 }), openPR(2)];
    await expect(isSessionGreen({ prs }, github, log)).resolves.toBe(true);
    expect(getPullState).toHaveBeenCalledTimes(1);
    expect(getPullState).toHaveBeenCalledWith('acme', 'widgets', 2);
  });

  it('testGreenPRBypassAllMergedNotGreen', async () => {
    const { log } = spyLog();
    const { github, getPullState } = fakeGitHub({}, {});
    const prs = [openPR(1, { merged_at: 100 }), openPR(2, { merged_at: 200 })];
    await expect(isSessionGreen({ prs }, github, log)).resolves.toBe(false);
    expect(getPullState).not.toHaveBeenCalled();
  });

  it('testGreenPRBypassGithubUnavailableNotGreen', async () => {
    // No client at all: not green, and a warning is logged.
    const missing = spyLog();
    await expect(isSessionGreen({ prs: [openPR(1)] }, undefined, missing.log)).resolves.toBe(false);
    expect(missing.warn).toHaveBeenCalledTimes(1);

    // A call that throws (for example a non-200 response): not green, and a warning is logged.
    const thrown = spyLog();
    const { github } = fakeGitHub({}, {});
    await expect(isSessionGreen({ prs: [openPR(9)] }, github, thrown.log)).resolves.toBe(false);
    expect(thrown.warn).toHaveBeenCalledTimes(1);
  });

  it('testGreenPRBypassMalformedRepoNotGreen', async () => {
    const { log, warn } = spyLog();
    const { github, getPullState } = fakeGitHub({ 1: { state: 'open', headSha: 'a1' } }, { a1: [run('success')] });
    const prs = [openPR(1, { repo: 'no-slash' })];
    await expect(isSessionGreen({ prs }, github, log)).resolves.toBe(false);
    expect(getPullState).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
