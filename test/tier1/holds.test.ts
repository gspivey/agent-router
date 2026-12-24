import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  deriveHolds,
  isRepeatBlocked,
  releaseHolds,
} from '../../src/holds.js';
import type { BlockedMeta, SessionMeta } from '../../src/session-files.js';

const REPO = 'my-org/my-repo';

function session(
  id: string,
  createdAt: number,
  patch: Partial<Omit<SessionMeta, 'session_id' | 'created_at'>> = {},
): SessionMeta {
  return {
    session_id: id,
    original_prompt: 'p',
    repo: REPO,
    status: 'completed',
    created_at: createdAt,
    completed_at: createdAt + 1,
    prs: [],
    ...patch,
  };
}

function blockedSession(
  id: string,
  createdAt: number,
  blocked: BlockedMeta,
  patch: Partial<Omit<SessionMeta, 'session_id' | 'created_at'>> = {},
): SessionMeta {
  return session(id, createdAt, { status: 'blocked', blocked, ...patch });
}

/** In-memory stand-in for the listSessions and writeBlockedReleasedAt surface of SessionFiles. */
function fakeFiles(sessions: SessionMeta[]) {
  const writes: Array<{ id: string; at: number }> = [];
  return {
    writes,
    listSessions: (): SessionMeta[] => sessions,
    writeBlockedReleasedAt(id: string, at: number): void {
      writes.push({ id, at });
      const target = sessions.find((s) => s.session_id === id);
      if (target?.blocked) target.blocked.released_at = at;
    },
  };
}

describe('deriveHolds', () => {
  it('testDeriveHoldsItemHeldWhenNewestBlocked', () => {
    const sessions = [blockedSession('s1', 100, { item: '151a' })];
    const holds = deriveHolds(sessions, REPO);
    expect([...holds.items]).toEqual(['151a']);
    expect(holds.runHeld).toBe(false);
  });

  it('testDeriveHoldsIgnoresReleased', () => {
    const sessions = [blockedSession('s1', 100, { item: '151a', released_at: 150 })];
    expect(deriveHolds(sessions, REPO).items.size).toBe(0);
  });

  it('testDeriveHoldsLaterSessionClearsHold', () => {
    // s2 names 151a through meta.item and completed: it is the newest naming the item, so 151a is not held.
    const sessions = [
      blockedSession('s1', 100, { item: '151a' }),
      session('s2', 200, { status: 'completed', item: '151a' }),
    ];
    expect(deriveHolds(sessions, REPO).items.size).toBe(0);
  });

  it('testDeriveHoldsRunWideHold', () => {
    const sessions = [blockedSession('s1', 100, { reason_code: 'toolchain' })];
    const holds = deriveHolds(sessions, REPO);
    expect(holds.runHeld).toBe(true);
    expect(holds.items.size).toBe(0);
  });

  it('testDeriveHoldsIgnoresOtherRepos', () => {
    const sessions = [blockedSession('s1', 100, { item: '151a' }, { repo: 'other/repo' })];
    const holds = deriveHolds(sessions, REPO);
    expect(holds.items.size).toBe(0);
    expect(holds.runHeld).toBe(false);
  });

  it('holds the item named by meta.item when the newest session names it via blocked.item', () => {
    // Picked 151a (meta.item) but ended blocked on 151b: only 151b is held.
    const sessions = [blockedSession('s1', 100, { item: '151b' }, { item: '151a' })];
    expect([...deriveHolds(sessions, REPO).items].sort()).toEqual(['151b']);
  });

  it('testPropertyDeriveHolds', () => {
    const ITEMS = ['151a', '152', '153'];
    const sessionArb = fc.record({
      repo: fc.constantFrom('my-org/my-repo', 'other/repo'),
      status: fc.constantFrom<SessionMeta['status']>('active', 'completed', 'failed', 'abandoned', 'blocked'),
      metaItem: fc.option(fc.constantFrom(...ITEMS), { nil: undefined }),
      blocked: fc.option(
        fc.record({
          item: fc.option(fc.constantFrom(...ITEMS), { nil: undefined }),
          released: fc.boolean(),
        }),
        { nil: undefined },
      ),
    });

    fc.assert(
      fc.property(fc.array(sessionArb, { maxLength: 12 }), (raw) => {
        // Unique created_at per position, so "newest" is well defined.
        const sessions: SessionMeta[] = raw.map((r, i) => {
          const s: SessionMeta = {
            session_id: `s${i}`,
            original_prompt: 'p',
            repo: r.repo,
            status: r.status,
            created_at: 1_000 + i,
            completed_at: null,
            prs: [],
          };
          if (r.metaItem !== undefined) s.item = r.metaItem;
          if (r.blocked !== undefined) {
            const b: BlockedMeta = {};
            if (r.blocked.item !== undefined) b.item = r.blocked.item;
            if (r.blocked.released) b.released_at = 2_000;
            s.blocked = b;
          }
          return s;
        });

        const holds = deriveHolds(sessions, REPO);
        const own = sessions.filter((s) => s.repo === REPO);
        const namesItem = (s: SessionMeta, id: string) => s.item === id || s.blocked?.item === id;

        // Oracle: an item is held exactly when the newest own session naming it is
        // blocked on it with no released_at.
        for (const id of ITEMS) {
          const naming = own.filter((s) => namesItem(s, id));
          const newest = naming.reduce<SessionMeta | undefined>(
            (best, s) => (best === undefined || s.created_at > best.created_at ? s : best),
            undefined,
          );
          const expected =
            newest !== undefined &&
            newest.status === 'blocked' &&
            newest.blocked?.item === id &&
            newest.blocked.released_at === undefined;
          expect(holds.items.has(id)).toBe(expected);
        }

        // Oracle: run-wide hold when any own blocked session has no item and no released_at.
        const expectedRunHeld = own.some(
          (s) => s.status === 'blocked' && !s.blocked?.item && s.blocked?.released_at === undefined,
        );
        expect(holds.runHeld).toBe(expectedRunHeld);
      }),
      { numRuns: 200 },
    );
  });
});

describe('releaseHolds', () => {
  it('testReleaseHoldsSingleItem', () => {
    const sessions = [
      blockedSession('a', 100, { item: '151a' }),
      blockedSession('b', 200, { item: '152' }),
    ];
    const files = fakeFiles(sessions);
    const count = releaseHolds(files, REPO, '151a', 500);
    expect(count).toBe(1);
    expect(files.writes).toEqual([{ id: 'a', at: 500 }]);
    expect(deriveHolds(sessions, REPO).items.has('152')).toBe(true);
    expect(deriveHolds(sessions, REPO).items.has('151a')).toBe(false);
  });

  it('testReleaseHoldsAllIncludingRunWide', () => {
    const sessions = [
      blockedSession('a', 100, { item: '151a' }),
      blockedSession('b', 200, { reason_code: 'access' }),
      blockedSession('c', 300, { item: '152', released_at: 150 }),
    ];
    const files = fakeFiles(sessions);
    expect(releaseHolds(files, REPO, undefined, 500)).toBe(2);
    expect(files.writes.map((w) => w.id).sort()).toEqual(['a', 'b']);
    expect(deriveHolds(sessions, REPO).runHeld).toBe(false);
  });

  it('testReleaseHoldsItemLeavesRunWideHold', () => {
    const sessions = [
      blockedSession('a', 100, { reason_code: 'access' }),
      blockedSession('b', 200, { item: '151a' }),
    ];
    const files = fakeFiles(sessions);
    expect(releaseHolds(files, REPO, '151a', 500)).toBe(1);
    expect(deriveHolds(sessions, REPO).runHeld).toBe(true);
  });

  it('skips sessions of other repos and sessions that are not blocked', () => {
    const sessions = [
      blockedSession('a', 100, { item: '151a' }, { repo: 'other/repo' }),
      session('b', 200, { status: 'completed', blocked: { item: '151a' } }),
    ];
    const files = fakeFiles(sessions);
    expect(releaseHolds(files, REPO, '151a', 500)).toBe(0);
    expect(files.writes).toEqual([]);
  });
});

describe('isRepeatBlocked', () => {
  it('testIsRepeatBlockedAfterRelease', () => {
    const sessions = [
      blockedSession('new', 300, { item: '151a' }),
      blockedSession('old', 100, { item: '151a', released_at: 200 }),
    ];
    expect(isRepeatBlocked(sessions, REPO, '151a')).toBe(true);
  });

  it('testIsRepeatBlockedFalseWithoutRelease', () => {
    const sessions = [
      blockedSession('new', 300, { item: '151a' }),
      blockedSession('old', 100, { item: '151a' }),
    ];
    expect(isRepeatBlocked(sessions, REPO, '151a')).toBe(false);
  });

  it('testIsRepeatBlockedFalseAfterOtherEnd', () => {
    const sessions = [
      blockedSession('new', 300, { item: '151a' }),
      session('old', 100, { status: 'completed', item: '151a' }),
    ];
    expect(isRepeatBlocked(sessions, REPO, '151a')).toBe(false);
  });
});
