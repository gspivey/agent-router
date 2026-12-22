import BetterSqlite3 from 'better-sqlite3';

export interface NewEvent {
  repo: string;
  prNumber: number | null;
  eventType: string;
  payload: string;
  receivedAt: number;
}

export interface Session {
  sessionId: string;
  repo: string;
  prNumber: number;
  lastWakedAt: number | null;
}

export interface PendingWake {
  repo: string;
  prNumber: number;
  eventId: number;
  deferredUntil: number;
  createdAt: number;
}

export interface CronState {
  name: string;
  paused: boolean;
  updatedAt: number;
  lastFiredAt: number | null;
}

export interface Database {
  insertEvent(event: NewEvent): number;
  updateEventProcessed(id: number, wakeTriggered: boolean): void;
  markStaleEvents(olderThanSeconds: number): void;
  findSession(repo: string, prNumber: number): Session | null;
  tryAcquireWakeSlot(
    repo: string,
    prNumber: number,
    cooldownSeconds: number,
    nowSeconds: number
  ): boolean;
  getLastWakedAt(repo: string, prNumber: number): number | null;
  insertSession(repo: string, prNumber: number, sessionId: string): void;
  insertOutboundComment(commentId: number, sessionId: string, repo: string, prNumber: number): void;
  isOutboundComment(commentId: number): boolean;
  pruneOutboundComments(olderThanSeconds: number): void;
  upsertPendingWake(repo: string, prNumber: number, eventId: number, deferredUntil: number): void;
  getDuePendingWakes(nowSeconds: number): PendingWake[];
  clearPendingWake(repo: string, prNumber: number): void;
  getEventById(eventId: number): { eventType: string; payload: string } | undefined;
  getCronState(name: string): CronState | null;
  setCronPaused(name: string, paused: boolean): void;
  getAllCronStates(): CronState[];
  /**
   * Record that a cron named `name` fired at unix-second timestamp `nowS`.
   * Creates the row if it does not yet exist (the cron has never been paused/resumed).
   * Safe to call repeatedly; only `last_fired_at` and `updated_at` change.
   */
  setLastFiredAt(name: string, nowS: number): void;
  walCheckpoint(): void;
  shutdown(): Promise<void>;
  /**
   * The underlying `better-sqlite3` handle. Exposed so the task-attempt-outcome
   * layer (`initTaskDatabase`) can share the same open connection (and its WAL
   * mode) rather than opening a second handle to the same file.
   */
  raw(): BetterSqlite3.Database;
}

const SESSIONS_DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  repo          TEXT NOT NULL,
  pr_number     INTEGER NOT NULL,
  session_id    TEXT NOT NULL,
  last_waked_at INTEGER,
  created_at    INTEGER NOT NULL,
  UNIQUE(repo, pr_number)
);
`;

const SESSIONS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_sessions_repo_pr
  ON sessions(repo, pr_number);
`;

const EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  pr_number       INTEGER,
  event_type      TEXT NOT NULL,
  payload         TEXT NOT NULL,
  received_at     INTEGER NOT NULL,
  processed_at    INTEGER,
  wake_triggered  INTEGER CHECK (wake_triggered IN (0, 1))
);
`;

const EVENTS_INDEX_UNPROCESSED = `
CREATE INDEX IF NOT EXISTS idx_events_unprocessed
  ON events(processed_at) WHERE processed_at IS NULL;
`;

const EVENTS_INDEX_REPO_PR = `
CREATE INDEX IF NOT EXISTS idx_events_repo_pr
  ON events(repo, pr_number);
`;

const OUTBOUND_COMMENTS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_outbound_comments (
  comment_id  INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL,
  repo        TEXT NOT NULL,
  pr_number   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
`;

const OUTBOUND_COMMENTS_INDEX = `
CREATE INDEX IF NOT EXISTS idx_outbound_comments_created
  ON daemon_outbound_comments(created_at);
`;

const PENDING_WAKES_DDL = `
CREATE TABLE IF NOT EXISTS pending_wakes (
  repo           TEXT NOT NULL,
  pr_number      INTEGER NOT NULL,
  event_id       INTEGER NOT NULL,
  deferred_until INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  UNIQUE(repo, pr_number)
);
`;

const PENDING_WAKES_INDEX = `
CREATE INDEX IF NOT EXISTS idx_pending_wakes_deferred
  ON pending_wakes(deferred_until);
`;

const CRON_STATE_DDL = `
CREATE TABLE IF NOT EXISTS cron_state (
  name         TEXT PRIMARY KEY,
  paused       INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_fired_at INTEGER
);
`;

// Migration: add last_fired_at to cron_state for databases created before this column existed.
// SQLite has no IF NOT EXISTS for ADD COLUMN, so the migration reads the column list first and
// runs ADD_COLUMN_SQL only when last_fired_at is missing. Errors from either statement propagate.
const TABLE_INFO_PRAGMA = 'PRAGMA table_info(cron_state)';
const ADD_COLUMN_SQL = 'ALTER TABLE cron_state ADD COLUMN last_fired_at INTEGER';

export function initDatabase(dbPath: string): Database {
  const db = new BetterSqlite3(dbPath);

  // Enable WAL mode for concurrent reads during writes
  db.pragma('journal_mode = WAL');

  // Execute DDL
  db.exec(SESSIONS_DDL);
  db.exec(SESSIONS_INDEX);
  db.exec(EVENTS_DDL);
  db.exec(EVENTS_INDEX_UNPROCESSED);
  db.exec(EVENTS_INDEX_REPO_PR);
  db.exec(OUTBOUND_COMMENTS_DDL);
  db.exec(OUTBOUND_COMMENTS_INDEX);
  db.exec(PENDING_WAKES_DDL);
  db.exec(PENDING_WAKES_INDEX);
  db.exec(CRON_STATE_DDL);
  // Run migration for databases created before last_fired_at was added. Errors are not caught:
  // a failed pragma or ALTER TABLE must surface rather than leave the schema half-migrated.
  const cronStateColumns = db.prepare<[], { name: string }>(TABLE_INFO_PRAGMA).all();
  if (!cronStateColumns.some((column) => column.name === 'last_fired_at')) {
    db.exec(ADD_COLUMN_SQL);
  }

  // Prepared statements
  const insertEventStmt = db.prepare<{
    repo: string;
    pr_number: number | null;
    event_type: string;
    payload: string;
    received_at: number;
  }>(
    `INSERT INTO events (repo, pr_number, event_type, payload, received_at)
     VALUES (@repo, @pr_number, @event_type, @payload, @received_at)`
  );

  const updateEventProcessedStmt = db.prepare<{
    id: number;
    processed_at: number;
    wake_triggered: number;
  }>(
    `UPDATE events
     SET processed_at = @processed_at, wake_triggered = @wake_triggered
     WHERE id = @id`
  );

  const markStaleEventsStmt = db.prepare<{
    cutoff: number;
    now: number;
  }>(
    `UPDATE events
     SET processed_at = @now, wake_triggered = 0
     WHERE processed_at IS NULL AND received_at < @cutoff`
  );

  const findSessionStmt = db.prepare<{
    repo: string;
    pr_number: number;
  }>(
    `SELECT session_id, repo, pr_number, last_waked_at
     FROM sessions
     WHERE repo = @repo AND pr_number = @pr_number`
  );

  const insertSessionStmt = db.prepare<{
    repo: string;
    pr_number: number;
    session_id: string;
    created_at: number;
  }>(
    `INSERT INTO sessions (repo, pr_number, session_id, created_at)
     VALUES (@repo, @pr_number, @session_id, @created_at)
     ON CONFLICT(repo, pr_number) DO UPDATE SET
       session_id = excluded.session_id,
       last_waked_at = NULL`
  );

  const acquireWakeSlotStmt = db.prepare<{
    repo: string;
    pr_number: number;
    now: number;
  }>(
    `UPDATE sessions
     SET last_waked_at = @now
     WHERE repo = @repo AND pr_number = @pr_number`
  );

  const checkWakeSlotStmt = db.prepare<{
    repo: string;
    pr_number: number;
  }>(
    `SELECT last_waked_at FROM sessions
     WHERE repo = @repo AND pr_number = @pr_number`
  );

  // Outbound comment tracking prepared statements
  const insertOutboundCommentStmt = db.prepare<{
    comment_id: number;
    session_id: string;
    repo: string;
    pr_number: number;
    created_at: number;
  }>(
    `INSERT OR IGNORE INTO daemon_outbound_comments (comment_id, session_id, repo, pr_number, created_at)
     VALUES (@comment_id, @session_id, @repo, @pr_number, @created_at)`
  );

  const isOutboundCommentStmt = db.prepare<{ comment_id: number }>(
    `SELECT 1 FROM daemon_outbound_comments WHERE comment_id = @comment_id`
  );

  const pruneOutboundCommentsStmt = db.prepare<{ cutoff: number }>(
    `DELETE FROM daemon_outbound_comments WHERE created_at < @cutoff`
  );

  // Pending wakes prepared statements
  const upsertPendingWakeStmt = db.prepare<{
    repo: string;
    pr_number: number;
    event_id: number;
    deferred_until: number;
    created_at: number;
  }>(
    `INSERT INTO pending_wakes (repo, pr_number, event_id, deferred_until, created_at)
     VALUES (@repo, @pr_number, @event_id, @deferred_until, @created_at)
     ON CONFLICT(repo, pr_number) DO UPDATE SET
       event_id = excluded.event_id,
       deferred_until = excluded.deferred_until,
       created_at = excluded.created_at`
  );

  const getDuePendingWakesStmt = db.prepare<{ now: number }>(
    `SELECT repo, pr_number, event_id, deferred_until, created_at
     FROM pending_wakes
     WHERE deferred_until <= @now`
  );

  const clearPendingWakeStmt = db.prepare<{ repo: string; pr_number: number }>(
    `DELETE FROM pending_wakes WHERE repo = @repo AND pr_number = @pr_number`
  );

  const getEventByIdStmt = db.prepare<{ id: number }>(
    `SELECT event_type, payload FROM events WHERE id = @id`
  );

  // Cron state prepared statements
  const getCronStateStmt = db.prepare<{ name: string }>(
    `SELECT name, paused, updated_at, last_fired_at FROM cron_state WHERE name = @name`
  );

  const upsertCronStateStmt = db.prepare<{ name: string; paused: number; updated_at: number }>(
    `INSERT INTO cron_state (name, paused, updated_at)
     VALUES (@name, @paused, @updated_at)
     ON CONFLICT(name) DO UPDATE SET
       paused = excluded.paused,
       updated_at = excluded.updated_at`
  );

  const setLastFiredAtStmt = db.prepare<{ name: string; now_s: number }>(
    `INSERT INTO cron_state (name, paused, updated_at, last_fired_at)
     VALUES (@name, 0, @now_s, @now_s)
     ON CONFLICT(name) DO UPDATE SET
       last_fired_at = excluded.last_fired_at,
       updated_at = excluded.updated_at`
  );

  const getAllCronStatesStmt = db.prepare(
    `SELECT name, paused, updated_at, last_fired_at FROM cron_state`
  );

  // Atomic rate-limit transaction
  const tryAcquireWakeSlotTxn = db.transaction(
    (repo: string, prNumber: number, cooldownSeconds: number, nowSeconds: number): boolean => {
      const row = checkWakeSlotStmt.get({ repo, pr_number: prNumber }) as
        | { last_waked_at: number | null }
        | undefined;

      if (row === undefined) {
        return false;
      }

      const lastWakedAt = row.last_waked_at;
      if (lastWakedAt !== null && (nowSeconds - lastWakedAt) < cooldownSeconds) {
        return false;
      }

      acquireWakeSlotStmt.run({ repo, pr_number: prNumber, now: nowSeconds });
      return true;
    }
  );

  const database: Database = {
    insertEvent(event: NewEvent): number {
      const result = insertEventStmt.run({
        repo: event.repo,
        pr_number: event.prNumber,
        event_type: event.eventType,
        payload: event.payload,
        received_at: event.receivedAt,
      });
      return Number(result.lastInsertRowid);
    },

    updateEventProcessed(id: number, wakeTriggered: boolean): void {
      updateEventProcessedStmt.run({
        id,
        processed_at: Math.floor(Date.now() / 1000),
        wake_triggered: wakeTriggered ? 1 : 0,
      });
    },

    markStaleEvents(olderThanSeconds: number): void {
      const now = Math.floor(Date.now() / 1000);
      const cutoff = now - olderThanSeconds;
      markStaleEventsStmt.run({ cutoff, now });
    },

    findSession(repo: string, prNumber: number): Session | null {
      const row = findSessionStmt.get({ repo, pr_number: prNumber }) as
        | { session_id: string; repo: string; pr_number: number; last_waked_at: number | null }
        | undefined;

      if (row === undefined) {
        return null;
      }

      return {
        sessionId: row.session_id,
        repo: row.repo,
        prNumber: row.pr_number,
        lastWakedAt: row.last_waked_at,
      };
    },

    tryAcquireWakeSlot(
      repo: string,
      prNumber: number,
      cooldownSeconds: number,
      nowSeconds: number
    ): boolean {
      return tryAcquireWakeSlotTxn(repo, prNumber, cooldownSeconds, nowSeconds);
    },

    getLastWakedAt(repo: string, prNumber: number): number | null {
      const row = checkWakeSlotStmt.get({ repo, pr_number: prNumber }) as
        | { last_waked_at: number | null }
        | undefined;
      if (row === undefined) return null;
      return row.last_waked_at;
    },

    insertSession(repo: string, prNumber: number, sessionId: string): void {
      insertSessionStmt.run({
        repo,
        pr_number: prNumber,
        session_id: sessionId,
        created_at: Math.floor(Date.now() / 1000),
      });
    },

    insertOutboundComment(commentId: number, sessionId: string, repo: string, prNumber: number): void {
      insertOutboundCommentStmt.run({
        comment_id: commentId,
        session_id: sessionId,
        repo,
        pr_number: prNumber,
        created_at: Math.floor(Date.now() / 1000),
      });
    },

    isOutboundComment(commentId: number): boolean {
      const row = isOutboundCommentStmt.get({ comment_id: commentId });
      return row !== undefined;
    },

    pruneOutboundComments(olderThanSeconds: number): void {
      const cutoff = Math.floor(Date.now() / 1000) - olderThanSeconds;
      pruneOutboundCommentsStmt.run({ cutoff });
    },

    upsertPendingWake(repo: string, prNumber: number, eventId: number, deferredUntil: number): void {
      upsertPendingWakeStmt.run({
        repo,
        pr_number: prNumber,
        event_id: eventId,
        deferred_until: deferredUntil,
        created_at: Math.floor(Date.now() / 1000),
      });
    },

    getDuePendingWakes(nowSeconds: number): PendingWake[] {
      const rows = getDuePendingWakesStmt.all({ now: nowSeconds }) as Array<{
        repo: string;
        pr_number: number;
        event_id: number;
        deferred_until: number;
        created_at: number;
      }>;
      return rows.map((r) => ({
        repo: r.repo,
        prNumber: r.pr_number,
        eventId: r.event_id,
        deferredUntil: r.deferred_until,
        createdAt: r.created_at,
      }));
    },

    clearPendingWake(repo: string, prNumber: number): void {
      clearPendingWakeStmt.run({ repo, pr_number: prNumber });
    },

    getEventById(eventId: number): { eventType: string; payload: string } | undefined {
      const row = getEventByIdStmt.get({ id: eventId }) as
        | { event_type: string; payload: string }
        | undefined;
      if (row === undefined) return undefined;
      return { eventType: row.event_type, payload: row.payload };
    },

    getCronState(name: string): CronState | null {
      const row = getCronStateStmt.get({ name }) as
        | { name: string; paused: number; updated_at: number; last_fired_at: number | null }
        | undefined;
      if (row === undefined) return null;
      return { name: row.name, paused: row.paused === 1, updatedAt: row.updated_at, lastFiredAt: row.last_fired_at ?? null };
    },

    setCronPaused(name: string, paused: boolean): void {
      upsertCronStateStmt.run({
        name,
        paused: paused ? 1 : 0,
        updated_at: Math.floor(Date.now() / 1000),
      });
    },

    getAllCronStates(): CronState[] {
      const rows = getAllCronStatesStmt.all() as Array<{
        name: string;
        paused: number;
        updated_at: number;
        last_fired_at: number | null;
      }>;
      return rows.map((r) => ({
        name: r.name,
        paused: r.paused === 1,
        updatedAt: r.updated_at,
        lastFiredAt: r.last_fired_at ?? null,
      }));
    },

    setLastFiredAt(name: string, nowS: number): void {
      setLastFiredAtStmt.run({ name, now_s: nowS });
    },

    walCheckpoint(): void {
      db.pragma('wal_checkpoint(TRUNCATE)');
    },

    shutdown(): Promise<void> {
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();
      return Promise.resolve();
    },

    raw(): BetterSqlite3.Database {
      return db;
    },
  };

  return database;
}
