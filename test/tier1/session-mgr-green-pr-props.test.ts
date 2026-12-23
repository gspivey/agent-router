/**
 * Property test: green-PR bypass single injection (papercuts W1 task 14.3, Property 3,
 * Requirements 4.4, 4.5, 4.6).
 *
 * Models two inactivity fires of one session. Between them, a green first fire injects the
 * prompt and persists `green_pr_injected`, as tryGreenPRBypass does. Checks that the injection
 * happens at most once and exactly when the first fire is green, and that the second fire
 * never reports green. Uses the exported pure isSessionGreen with a fake GitHubClient.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { isSessionGreen } from '../../src/session-mgr.js';
import type { SessionMeta } from '../../src/session-files.js';
import type { CheckRunSummary, GitHubClient, PullState } from '../../src/github.js';
import { createLogger } from '../../src/log.js';

const log = createLogger({ level: 'error', output: () => {} });

interface PRSpec {
  merged: boolean;
  green: boolean;
}

/** GitHub fake: PR number i is open with head `sha-i`; green PRs have one passing check. */
function githubFor(specs: PRSpec[]): GitHubClient {
  return {
    async getPullState(_o: string, _r: string, prNumber: number): Promise<PullState> {
      return { number: prNumber, state: 'open', merged: false, mergeCommitSha: null, headSha: `sha-${prNumber}` };
    },
    async getCheckRunsForRef(_o: string, _r: string, ref: string): Promise<CheckRunSummary[]> {
      const index = Number(ref.replace('sha-', ''));
      const green = specs[index]?.green === true;
      return [{ id: 1, name: 'ci', status: 'completed', conclusion: green ? 'success' : 'failure' }];
    },
    async mergePullRequest(): Promise<never> {
      throw new Error('not used');
    },
    async getFileContents(): Promise<string> {
      throw new Error('not used');
    },
  };
}

const prSpecs = fc.array(
  fc.record({ merged: fc.boolean(), green: fc.boolean() }),
  { minLength: 0, maxLength: 5 },
);

describe('green-PR bypass single injection (task 14.3)', () => {
  it('testGreenPRBypassSingleInjection: at most one injection, on the first green fire only', async () => {
    await fc.assert(
      fc.asyncProperty(prSpecs, async (specs) => {
        const prs: SessionMeta['prs'] = specs.map((s, i) => ({
          repo: 'acme/widgets',
          pr_number: i,
          registered_at: 1,
          ...(s.merged ? { merged_at: 1 } : {}),
        }));
        const github = githubFor(specs);
        const meta: Pick<SessionMeta, 'prs' | 'green_pr_injected'> = { prs };

        // Fire 1: green only when some PR is unmerged and every unmerged PR is green.
        const unmerged = specs.filter((s) => !s.merged);
        const expectFirstGreen = unmerged.length > 0 && unmerged.every((s) => s.green);
        const firstGreen = await isSessionGreen(meta, github, log);
        expect(firstGreen).toBe(expectFirstGreen);

        let injections = 0;
        if (firstGreen) {
          injections += 1;
          meta.green_pr_injected = true; // persisted by tryGreenPRBypass before injecting
        }

        // Fire 2: the flag is set (or the PRs were not green), so no second injection.
        const secondGreen = await isSessionGreen(meta, github, log);
        if (secondGreen) injections += 1;

        expect(secondGreen).toBe(false);
        expect(injections).toBeLessThanOrEqual(1);
      }),
      { numRuns: 200 },
    );
  });
});
