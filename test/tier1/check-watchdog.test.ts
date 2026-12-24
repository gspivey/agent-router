import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  nudgeKey,
  allTerminal,
  summarizeConclusion,
  resolveCiSignal,
  shouldLogDegraded,
  createCheckWatchdog,
  CI_DEGRADED_LOG_INTERVAL_MS,
  CI_START_NUDGE_DELAY_MS,
  evaluateCiStartNudge,
  ciStartNudgePrompt,
  type CiStartObservation,
  type WatchdogSession,
} from '../../src/check-watchdog.js';
import type {
  CheckRunSummary,
  ProbeResult,
  CombinedStatusSummary,
  GitHubClient,
  CiProbeClient,
  PullState,
} from '../../src/github.js';
import type { SessionManager } from '../../src/session-mgr.js';

const RUN: CheckRunSummary = { id: 1, name: 'ci', status: 'completed', conclusion: 'success' };
const ok = (data: CheckRunSummary[]): ProbeResult<CheckRunSummary[]> => ({ status: 200, data });
const fail = (status: number): ProbeResult<CheckRunSummary[]> => ({ status, data: null });
const okCombined = (states: string[]): ProbeResult<CombinedStatusSummary> => ({
  status: 200,
  data: { statuses: states.map((state, i) => ({ context: `ctx${i}`, state })) },
});
const failCombined = (status: number): ProbeResult<CombinedStatusSummary> => ({ status, data: null });

describe('resolveCiSignal', () => {
  it('testResolveCiSignalUsesCheckRunsOn200', () => {
    const sig = resolveCiSignal(ok([RUN]), null, null);
    expect(sig).toEqual({ runs: [RUN], degraded: false, blind: false, unknownSources: [] });
  });

  it('testResolveCiSignalFallsBackOn403', () => {
    const actionRun: CheckRunSummary = { id: 9, name: 'wf', status: 'in_progress', conclusion: null };
    const sig = resolveCiSignal(fail(403), ok([actionRun]), okCombined([]));
    expect(sig).toEqual({ runs: [actionRun], degraded: true, blind: false, unknownSources: [] });
  });

  it('testResolveCiSignalFallsBackOn404', () => {
    const sig = resolveCiSignal(fail(404), fail(404), okCombined(['success', 'pending', 'failure']));
    expect(sig.degraded).toBe(true);
    expect(sig.blind).toBe(false);
    expect(sig.runs).toEqual([
      { id: 0, name: 'ctx0', status: 'completed', conclusion: 'success' },
      { id: 0, name: 'ctx1', status: 'in_progress', conclusion: null },
      { id: 0, name: 'ctx2', status: 'completed', conclusion: 'failure' },
    ]);
  });

  it('testResolveCiSignalBlindWhenFallbacksFail', () => {
    const sig = resolveCiSignal(fail(403), fail(500), failCombined(500));
    expect(sig).toEqual({
      runs: [],
      degraded: true,
      blind: true,
      unknownSources: ['actions_runs', 'combined_status'],
    });
  });

  it('testResolveCiSignalUnknownWhenOneFallbackFails', () => {
    const allSuccess = okCombined(['success', 'success']);
    const actionsFailed = resolveCiSignal(fail(403), fail(500), allSuccess);
    expect(actionsFailed).toEqual({ runs: [], degraded: true, blind: true, unknownSources: ['actions_runs'] });

    const combinedFailed = resolveCiSignal(fail(403), ok([RUN]), failCombined(500));
    expect(combinedFailed).toEqual({ runs: [], degraded: true, blind: true, unknownSources: ['combined_status'] });
  });

  it('testResolveCiSignalActions404StillUsesCombinedStatus', () => {
    const sig = resolveCiSignal(fail(403), fail(404), okCombined(['success']));
    expect(sig.blind).toBe(false);
    expect(sig.unknownSources).toEqual([]);
    expect(sig.runs).toEqual([{ id: 0, name: 'ctx0', status: 'completed', conclusion: 'success' }]);
  });

  it('testResolveCiSignalUnknownOn500', () => {
    const sig = resolveCiSignal(fail(500), ok([RUN]), okCombined(['success']));
    expect(sig).toEqual({ runs: [], degraded: false, blind: false, unknownSources: [] });
  });
});

describe('shouldLogDegraded', () => {
  it('testShouldLogDegradedWindow', () => {
    expect(shouldLogDegraded(undefined, 0)).toBe(true);
    expect(shouldLogDegraded(1_000, 1_000 + CI_DEGRADED_LOG_INTERVAL_MS - 1)).toBe(false);
    expect(shouldLogDegraded(1_000, 1_000 + CI_DEGRADED_LOG_INTERVAL_MS)).toBe(true);
  });

  it('testPropertyDegradedLogRateLimit: logs exactly when the window has elapsed', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), fc.integer({ min: 0, max: 1e12 }), (last, now) => {
        const expected = now - last >= CI_DEGRADED_LOG_INTERVAL_MS;
        return shouldLogDegraded(last, now) === expected;
      }),
      { numRuns: 100 },
    );
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e12 }), (now) => shouldLogDegraded(undefined, now) === true),
      { numRuns: 100 },
    );
  });
});

describe('nudgeKey', () => {
  it('returns a stable key for the same inputs', () => {
    expect(nudgeKey(42, 'abc123', 'success')).toBe('42:abc123:success');
    expect(nudgeKey(42, 'abc123', 'success')).toBe('42:abc123:success');
  });

  it('changes when head sha changes (new push)', () => {
    const k1 = nudgeKey(1, 'sha-old', 'success');
    const k2 = nudgeKey(1, 'sha-new', 'success');
    expect(k1).not.toBe(k2);
  });

  it('changes when conclusion changes', () => {
    const k1 = nudgeKey(1, 'sha1', 'success');
    const k2 = nudgeKey(1, 'sha1', 'failure');
    expect(k1).not.toBe(k2);
  });

  it('changes when PR number changes', () => {
    const k1 = nudgeKey(1, 'sha1', 'success');
    const k2 = nudgeKey(2, 'sha1', 'success');
    expect(k1).not.toBe(k2);
  });

  it('property: key is deterministic', () => {
    fc.assert(
      fc.property(
        fc.nat(),
        fc.hexaString({ minLength: 7, maxLength: 40 }),
        fc.constantFrom('success', 'failure', 'cancelled'),
        (pr, sha, conclusion) => {
          return nudgeKey(pr, sha, conclusion) === nudgeKey(pr, sha, conclusion);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('property: different inputs produce different keys', () => {
    fc.assert(
      fc.property(
        fc.nat(),
        fc.hexaString({ minLength: 7, maxLength: 40 }),
        fc.hexaString({ minLength: 7, maxLength: 40 }),
        fc.constantFrom('success', 'failure'),
        (pr, sha1, sha2, conclusion) => {
          if (sha1 === sha2) return true; // skip identical inputs
          return nudgeKey(pr, sha1, conclusion) !== nudgeKey(pr, sha2, conclusion);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('allTerminal', () => {
  it('returns false for empty array (no checks have run)', () => {
    expect(allTerminal([])).toBe(false);
  });

  it('returns true when all checks are completed', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'test', status: 'completed', conclusion: 'failure' },
    ];
    expect(allTerminal(runs)).toBe(true);
  });

  it('returns false when any check is in_progress', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'test', status: 'in_progress', conclusion: null },
    ];
    expect(allTerminal(runs)).toBe(false);
  });

  it('returns false when any check is queued', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'test', status: 'queued', conclusion: null },
    ];
    expect(allTerminal(runs)).toBe(false);
  });

  it('property: terminal iff all completed', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.nat(),
            name: fc.string({ minLength: 1, maxLength: 20 }),
            status: fc.constantFrom('queued', 'in_progress', 'completed') as fc.Arbitrary<'queued' | 'in_progress' | 'completed'>,
            conclusion: fc.constantFrom('success', 'failure', null) as fc.Arbitrary<string | null>,
          }),
          { minLength: 1, maxLength: 10 },
        ),
        (runs) => {
          const expected = runs.every((r) => r.status === 'completed');
          return allTerminal(runs) === expected;
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('summarizeConclusion', () => {
  it('returns success when all checks pass or are skipped', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'skip', status: 'completed', conclusion: 'skipped' },
    ];
    expect(summarizeConclusion(runs)).toBe('success');
  });

  it('returns failure when any check has a non-success/skipped conclusion', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'lint', status: 'completed', conclusion: 'success' },
      { id: 2, name: 'test', status: 'completed', conclusion: 'failure' },
    ];
    expect(summarizeConclusion(runs)).toBe('failure');
  });

  it('returns failure for cancelled checks', () => {
    const runs: CheckRunSummary[] = [
      { id: 1, name: 'test', status: 'completed', conclusion: 'cancelled' },
    ];
    expect(summarizeConclusion(runs)).toBe('failure');
  });
});

// ---------------------------------------------------------------------------
// poll and getCiHealth, with fake GitHub, session and log deps (papercuts W2 tasks 6.1, 6.2)
// ---------------------------------------------------------------------------

const CI_REPO = 'acme/api';
const HEAD_SHA = 'abcdef1234567890';
const SESSION: WatchdogSession = {
  session_id: 'sess-1',
  status: 'active',
  prs: [{ repo: CI_REPO, pr_number: 7, registered_at: 0 }],
};

interface FakeCi {
  checkRuns: ProbeResult<CheckRunSummary[]>;
  actions: ProbeResult<CheckRunSummary[]>;
  combined: ProbeResult<CombinedStatusSummary>;
}

/** A watchdog over fake deps. The CI answers and the session list are read at call time, so tests can change them. */
function harness(ci: FakeCi) {
  const sessions: { list: WatchdogSession[] } = { list: [SESSION] };
  const prompts: string[] = [];
  const warns: Array<{ msg: string; fields: Record<string, unknown> | undefined }> = [];
  let clock = 0;
  const github: Pick<GitHubClient, 'getPullState'> & CiProbeClient = {
    async getPullState(_owner, _repo, prNumber): Promise<PullState> {
      return { number: prNumber, state: 'open', merged: false, mergeCommitSha: null, headSha: HEAD_SHA };
    },
    async probeCheckRuns() {
      return ci.checkRuns;
    },
    async probeActionsRuns() {
      return ci.actions;
    },
    async probeCombinedStatus() {
      return ci.combined;
    },
  };
  const sessionMgr: Pick<SessionManager, 'injectPrompt'> & { getActiveSession(sessionId: string): unknown } = {
    getActiveSession: () => ({}),
    async injectPrompt(_sessionId: string, prompt: string): Promise<void> {
      prompts.push(prompt);
    },
  };
  const watchdog = createCheckWatchdog({
    github,
    sessionMgr,
    sessionFiles: { listSessions: () => sessions.list },
    log: {
      info() {},
      warn(msg: string, fields?: Record<string, unknown>) {
        warns.push({ msg, fields });
      },
      error() {},
    },
    now: () => clock,
  });
  return {
    watchdog,
    sessions,
    prompts,
    warns,
    setNow(ms: number): void {
      clock = ms;
    },
  };
}

const actionsGreen = ok([{ id: 9, name: 'wf', status: 'completed', conclusion: 'success' }]);
const combinedGreen = okCombined(['success']);

describe('check watchdog poll uses the fallback (papercuts W2 task 6.1)', () => {
  it('testPollWakesSessionOnFallbackResults', async () => {
    const h = harness({ checkRuns: fail(403), actions: actionsGreen, combined: combinedGreen });
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('CI checks are green');
  });

  it('testPollDoesNotWakeWhenOneFallbackFails', async () => {
    const h = harness({ checkRuns: fail(403), actions: fail(500), combined: combinedGreen });
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);
    const unknown = h.warns.filter((w) => w.msg === 'ci_signal_unknown');
    expect(unknown).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ source: 'actions_runs', status: 500 }) }),
    ]);
  });

  it('testPollLogsDegradedOncePerInterval', async () => {
    const h = harness({ checkRuns: fail(403), actions: ok([]), combined: okCombined([]) });
    const degradedLines = (): number => h.warns.filter((w) => w.msg === 'ci_signal_degraded').length;
    h.setNow(0);
    await h.watchdog.poll();
    h.setNow(10 * 60_000);
    await h.watchdog.poll();
    expect(degradedLines()).toBe(1);
    h.setNow(CI_DEGRADED_LOG_INTERVAL_MS);
    await h.watchdog.poll();
    expect(degradedLines()).toBe(2);
  });

  it('testPollLogsUnknownCheckRunsStatus', async () => {
    const h = harness({ checkRuns: fail(500), actions: fail(500), combined: failCombined(500) });
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);
    expect(h.warns).toEqual([
      expect.objectContaining({ msg: 'ci_signal_unknown', fields: expect.objectContaining({ source: 'check_runs', status: 500 }) }),
    ]);
  });
});

describe('check watchdog CI health (papercuts W2 task 6.1 getCiHealth)', () => {
  it('testCiHealthListsDegradedAndBlindRepos', async () => {
    const h = harness({ checkRuns: fail(403), actions: fail(500), combined: combinedGreen });
    await h.watchdog.poll();
    expect(h.watchdog.getCiHealth()).toEqual({ degraded_repos: [CI_REPO], blind_repos: [CI_REPO] });
  });

  it('testCiHealthClearsRepoAfterCheckRuns200', async () => {
    const ci: FakeCi = { checkRuns: fail(403), actions: actionsGreen, combined: combinedGreen };
    const h = harness(ci);
    await h.watchdog.poll();
    expect(h.watchdog.getCiHealth().degraded_repos).toEqual([CI_REPO]);
    ci.checkRuns = ok([]);
    await h.watchdog.poll();
    expect(h.watchdog.getCiHealth()).toEqual({ degraded_repos: [], blind_repos: [] });
  });

  it('testCiHealthDropsRepoWithoutPolledPrs', async () => {
    const h = harness({ checkRuns: fail(403), actions: fail(500), combined: combinedGreen });
    await h.watchdog.poll();
    h.sessions.list = [];
    await h.watchdog.poll();
    expect(h.watchdog.getCiHealth()).toEqual({ degraded_repos: [], blind_repos: [] });
  });

  it('testCiHealthKeepsRepoOnUnknownStatus', async () => {
    const ci: FakeCi = { checkRuns: fail(403), actions: fail(500), combined: combinedGreen };
    const h = harness(ci);
    await h.watchdog.poll();
    ci.checkRuns = fail(401);
    await h.watchdog.poll();
    expect(h.watchdog.getCiHealth()).toEqual({ degraded_repos: [CI_REPO], blind_repos: [CI_REPO] });
  });
});

// ---------------------------------------------------------------------------
// CI-start nudge (papercuts W2 tasks 7.1, 7.2)
// ---------------------------------------------------------------------------

const EMPTY_OBSERVATION: CiStartObservation = { checkRunsStatus: 200, checkRunCount: 0, combinedStatus: 200, statusCount: 0 };

describe('evaluateCiStartNudge (papercuts W2 task 7.1)', () => {
  it('testNudgeDueAfterDelay', () => {
    const first = evaluateCiStartNudge({ observation: EMPTY_OBSERVATION, firstEmptyAt: undefined, nudged: false, now: 1_000 });
    expect(first).toEqual({ due: false, firstEmptyAt: 1_000 });
    const later = evaluateCiStartNudge({
      observation: EMPTY_OBSERVATION,
      firstEmptyAt: 1_000,
      nudged: false,
      now: 1_000 + CI_START_NUDGE_DELAY_MS,
    });
    expect(later).toEqual({ due: true, firstEmptyAt: 1_000 });
  });

  it('testNudgeNotDueBeforeDelay', () => {
    const r = evaluateCiStartNudge({
      observation: EMPTY_OBSERVATION,
      firstEmptyAt: 0,
      nudged: false,
      now: CI_START_NUDGE_DELAY_MS - 1,
    });
    expect(r).toEqual({ due: false, firstEmptyAt: 0 });
  });

  it('testNudgeCountRestartsOnNon200', () => {
    const at = (observation: CiStartObservation) =>
      evaluateCiStartNudge({ observation, firstEmptyAt: 0, nudged: false, now: CI_START_NUDGE_DELAY_MS * 2 });
    expect(at({ ...EMPTY_OBSERVATION, checkRunsStatus: 403 })).toEqual({ due: false, firstEmptyAt: undefined });
    expect(at({ ...EMPTY_OBSERVATION, checkRunsStatus: 500 })).toEqual({ due: false, firstEmptyAt: undefined });
    expect(at({ ...EMPTY_OBSERVATION, combinedStatus: 500, statusCount: null })).toEqual({ due: false, firstEmptyAt: undefined });
  });

  it('testNudgeSuppressedWhenStatusesPresent', () => {
    const withStatus = evaluateCiStartNudge({
      observation: { ...EMPTY_OBSERVATION, statusCount: 1 },
      firstEmptyAt: 0,
      nudged: false,
      now: CI_START_NUDGE_DELAY_MS * 2,
    });
    expect(withStatus).toEqual({ due: false, firstEmptyAt: undefined });
    const withRuns = evaluateCiStartNudge({
      observation: { ...EMPTY_OBSERVATION, checkRunCount: 1 },
      firstEmptyAt: 0,
      nudged: false,
      now: CI_START_NUDGE_DELAY_MS * 2,
    });
    expect(withRuns).toEqual({ due: false, firstEmptyAt: undefined });
  });

  it('testNudgeNotRepeatedForNudgedSha', () => {
    const r = evaluateCiStartNudge({
      observation: EMPTY_OBSERVATION,
      firstEmptyAt: 0,
      nudged: true,
      now: CI_START_NUDGE_DELAY_MS * 4,
    });
    expect(r).toEqual({ due: false, firstEmptyAt: 0 });
  });

  it('testCiStartNudgePromptText', () => {
    expect(ciStartNudgePrompt('abc1234def')).toBe('CI did not start on abc1234. Call report_outcome with outcome blocked.');
  });

  it('testPropertyCiStartNudgeThreshold', () => {
    const NON_EMPTY: CiStartObservation[] = [
      { checkRunsStatus: 403, checkRunCount: 0, combinedStatus: null, statusCount: null },
      { checkRunsStatus: 500, checkRunCount: 0, combinedStatus: null, statusCount: null },
      { checkRunsStatus: 200, checkRunCount: 1, combinedStatus: null, statusCount: null },
      { checkRunsStatus: 200, checkRunCount: 0, combinedStatus: 500, statusCount: null },
      { checkRunsStatus: 200, checkRunCount: 0, combinedStatus: 200, statusCount: 2 },
    ];
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            empty: fc.boolean(),
            pick: fc.integer({ min: 0, max: NON_EMPTY.length - 1 }),
            dt: fc.integer({ min: 0, max: CI_START_NUDGE_DELAY_MS }),
          }),
          { maxLength: 30 },
        ),
        (steps) => {
          // Reference model: the count starts at the first empty observation of an unbroken run.
          let now = 0;
          let since: number | undefined;
          for (const step of steps) {
            now += step.dt;
            const observation = step.empty ? EMPTY_OBSERVATION : NON_EMPTY[step.pick]!;
            const result = evaluateCiStartNudge({ observation, firstEmptyAt: since, nudged: false, now });
            if (step.empty) {
              since = since ?? now;
            } else {
              since = undefined;
            }
            const expectedDue = since !== undefined && now - since >= CI_START_NUDGE_DELAY_MS;
            expect(result.due).toBe(expectedDue);
            expect(result.firstEmptyAt).toBe(since);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('check watchdog poll sends the CI-start nudge (papercuts W2 task 7.2)', () => {
  const NUDGE_TEXT = 'CI did not start on abcdef1. Call report_outcome with outcome blocked.';
  const unknownCombined = (warns: Array<{ msg: string; fields: Record<string, unknown> | undefined }>) =>
    warns.filter((w) => w.msg === 'ci_signal_unknown' && w.fields?.['source'] === 'combined_status');

  it('testPollInjectsCiStartNudgeOnce', async () => {
    const h = harness({ checkRuns: ok([]), actions: ok([]), combined: okCombined([]) });
    h.setNow(0);
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);

    h.setNow(CI_START_NUDGE_DELAY_MS);
    await h.watchdog.poll();
    expect(h.prompts).toEqual([NUDGE_TEXT]);

    h.setNow(CI_START_NUDGE_DELAY_MS * 3);
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(1);
  });

  it('testPollNoNudgeWhenStatusesExist', async () => {
    const h = harness({ checkRuns: ok([]), actions: ok([]), combined: okCombined(['pending']) });
    h.setNow(0);
    await h.watchdog.poll();
    h.setNow(CI_START_NUDGE_DELAY_MS * 2);
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);
  });

  it('testPollNoNudgeWhenCombinedStatusFails', async () => {
    const h = harness({ checkRuns: ok([]), actions: ok([]), combined: failCombined(500) });
    h.setNow(0);
    await h.watchdog.poll();
    h.setNow(CI_START_NUDGE_DELAY_MS * 2);
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);
    expect(unknownCombined(h.warns)).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ repo: CI_REPO, status: 500 }) }),
    ]);
  });

  it('testPollCiStartCountRestartsOnCheckRunsNon200', async () => {
    const ci: FakeCi = { checkRuns: ok([]), actions: ok([]), combined: okCombined([]) };
    const h = harness(ci);
    h.setNow(0);
    await h.watchdog.poll();
    // Empty for 10 minutes, then check-runs is 403: the count restarts and no nudge is sent.
    h.setNow(10 * 60_000);
    ci.checkRuns = fail(403);
    await h.watchdog.poll();
    // Empty again from 15 minutes: five minutes later is still short of the delay.
    ci.checkRuns = ok([]);
    h.setNow(15 * 60_000);
    await h.watchdog.poll();
    h.setNow(20 * 60_000);
    await h.watchdog.poll();
    expect(h.prompts).toHaveLength(0);
    // Fifteen minutes after the restart, the nudge is due.
    h.setNow(30 * 60_000);
    await h.watchdog.poll();
    expect(h.prompts).toEqual([NUDGE_TEXT]);
  });

  it('testPollLogsUnknownCombinedStatusOncePerInterval', async () => {
    const h = harness({ checkRuns: ok([]), actions: ok([]), combined: failCombined(500) });
    h.setNow(0);
    await h.watchdog.poll();
    h.setNow(5 * 60_000);
    await h.watchdog.poll();
    h.setNow(10 * 60_000);
    await h.watchdog.poll();
    expect(unknownCombined(h.warns)).toHaveLength(1);
    h.setNow(CI_DEGRADED_LOG_INTERVAL_MS);
    await h.watchdog.poll();
    expect(unknownCombined(h.warns)).toHaveLength(2);
    expect(h.prompts).toHaveLength(0);
  });
});
