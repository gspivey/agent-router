import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  nudgeKey,
  allTerminal,
  summarizeConclusion,
  resolveCiSignal,
  shouldLogDegraded,
  CI_DEGRADED_LOG_INTERVAL_MS,
} from '../../src/check-watchdog.js';
import type { CheckRunSummary, ProbeResult, CombinedStatusSummary } from '../../src/github.js';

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
