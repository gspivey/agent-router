import type { BlockedReleaseWriter, SessionFiles, SessionMeta } from './session-files.js';

/** Items held out of the queue, and whether a run-wide hold stops every item of the repo. */
export interface Holds {
  items: ReadonlySet<string>;
  runHeld: boolean;
}

/** Sessions of `repo`, newest first by `created_at`. Array sort is stable, so equal timestamps keep input order. */
function sessionsOfRepo(sessions: readonly SessionMeta[], repo: string): SessionMeta[] {
  return sessions
    .filter((s) => s.repo === repo)
    .slice()
    .sort((a, b) => b.created_at - a.created_at);
}

function namesItem(session: SessionMeta, item: string): boolean {
  return session.item === item || session.blocked?.item === item;
}

function isReleased(session: SessionMeta): boolean {
  return typeof session.blocked?.released_at === 'number';
}

/** True when `session` is blocked on `item` and has not been released by unhold. */
function holdsItem(session: SessionMeta, item: string): boolean {
  return session.status === 'blocked' && session.blocked?.item === item && !isReleased(session);
}

/**
 * Derives the holds of `repo` from session files. Holds are not stored anywhere else, so a
 * daemon restart loses nothing. An item is held when the newest session naming it (in
 * `meta.item` or `blocked.item`) is blocked on it and unreleased. A blocked session with no
 * `blocked.item` and no `released_at` is a run-wide hold.
 */
export function deriveHolds(sessions: readonly SessionMeta[], repo: string): Holds {
  const own = sessionsOfRepo(sessions, repo);

  const runHeld = own.some(
    (s) => s.status === 'blocked' && !s.blocked?.item && !isReleased(s),
  );

  const ids = new Set<string>();
  for (const s of own) {
    if (s.item) ids.add(s.item);
    if (s.blocked?.item) ids.add(s.blocked.item);
  }

  const items = new Set<string>();
  for (const id of ids) {
    // `own` is newest first, so the first session naming the item is the deciding one.
    const newest = own.find((s) => namesItem(s, id));
    if (newest !== undefined && holdsItem(newest, id)) items.add(id);
  }

  return { items, runHeld };
}

/**
 * Releases holds of `repo` by setting `blocked.released_at` on each unreleased blocked session.
 * With `item`, only sessions blocked on that item are released (a run-wide hold stays). With
 * `item` undefined, every unreleased blocked session of the repo is released. Returns the count.
 */
export function releaseHolds(
  files: Pick<SessionFiles, 'listSessions'> & BlockedReleaseWriter,
  repo: string,
  item: string | undefined,
  nowSec: number,
): number {
  let released = 0;
  for (const s of sessionsOfRepo(files.listSessions(), repo)) {
    if (s.status !== 'blocked' || !s.blocked || isReleased(s)) continue;
    if (item !== undefined && s.blocked.item !== item) continue;
    files.writeBlockedReleasedAt(s.session_id, nowSec);
    released++;
  }
  return released;
}

/**
 * True when the two newest sessions of `repo` naming `item` both ended blocked and the older one
 * was released: the operator released the item, the run picked it again, and it blocked again.
 */
export function isRepeatBlocked(sessions: readonly SessionMeta[], repo: string, item: string): boolean {
  const [newest, older] = sessionsOfRepo(sessions, repo).filter((s) => namesItem(s, item));
  return (
    newest !== undefined &&
    older !== undefined &&
    newest.status === 'blocked' &&
    older.status === 'blocked' &&
    isReleased(older)
  );
}
