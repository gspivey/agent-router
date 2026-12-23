import { describe, it, expect } from 'vitest';
import { canCronRefire, isRepeatedFailure } from '../../src/cron-guard.js';
import type { SessionMeta } from '../../src/session-files.js';

function makeMeta(overrides: Partial<SessionMeta>): SessionMeta {
  return {
    session_id: 'test-session-id',
    original_prompt: 'test prompt',
    repo: 'owner/repo',
    status: 'completed',
    created_at: Date.now(),
    completed_at: Date.now(),
    prs: [],
    ...overrides,
  };
}

function failed(reason: NonNullable<SessionMeta['termination_reason']>): SessionMeta {
  return makeMeta({ status: 'failed', termination_reason: reason });
}

describe('canCronRefire', () => {
  it('allows re-fire when no previous sessions exist', () => {
    expect(canCronRefire([])).toBe(true);
  });

  it('allows re-fire after a completed session', () => {
    expect(canCronRefire([makeMeta({ status: 'completed' })])).toBe(true);
  });

  it('allows re-fire after an abandoned session', () => {
    expect(canCronRefire([makeMeta({ status: 'abandoned' })])).toBe(true);
  });

  it('allows re-fire after a failed/timeout_inactivity session', () => {
    expect(canCronRefire([failed('timeout_inactivity')])).toBe(true);
  });

  it('allows re-fire after a failed/timeout_max_lifetime session', () => {
    expect(canCronRefire([failed('timeout_max_lifetime')])).toBe(true);
  });

  it('blocks re-fire after a failed session with a non-timeout reason', () => {
    expect(canCronRefire([failed('failed')])).toBe(false);
  });

  it('blocks re-fire after a failed session with no termination reason', () => {
    expect(canCronRefire([makeMeta({ status: 'failed' })])).toBe(false);
  });

  it('blocks re-fire when the newest failed/timeout is preceded by two failures', () => {
    expect(canCronRefire([failed('timeout_inactivity'), failed('failed'), failed('failed')])).toBe(false);
  });

  it('blocks re-fire when the newest three sessions are all failed, whatever the reasons', () => {
    const recent = [failed('timeout_inactivity'), failed('timeout_inactivity'), failed('timeout_max_lifetime')];
    expect(canCronRefire(recent)).toBe(false);
  });

  it('allows re-fire after a timeout when an older session in the window completed', () => {
    const recent = [failed('timeout_inactivity'), makeMeta({ status: 'completed' }), failed('failed')];
    expect(canCronRefire(recent)).toBe(true);
  });
});

describe('isRepeatedFailure', () => {
  it('is false with fewer than three terminal sessions', () => {
    expect(isRepeatedFailure([failed('failed'), failed('failed')])).toBe(false);
  });

  it('is true when the newest three are all failed', () => {
    expect(isRepeatedFailure([failed('failed'), failed('failed'), failed('failed')])).toBe(true);
  });

  it('ignores sessions older than the newest three', () => {
    const recent = [makeMeta({ status: 'completed' }), failed('failed'), failed('failed'), failed('failed')];
    expect(isRepeatedFailure(recent)).toBe(false);
  });
});

describe('canCronRefire with a blocked newest session (ROADMAP 187, task 1.1)', () => {
  it('testCanCronRefireBlockedIsClean', () => {
    // A blocked session is a clean end for the cron guard, like completed or abandoned.
    expect(canCronRefire([makeMeta({ status: 'blocked', termination_reason: 'blocked' })])).toBe(true);
    // Blocked after a failure is still clean: the newest session decides, not the history.
    expect(
      canCronRefire([
        makeMeta({ status: 'blocked', termination_reason: 'blocked' }),
        failed('failed'),
      ])
    ).toBe(true);
  });
});
