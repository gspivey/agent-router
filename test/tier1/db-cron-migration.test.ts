/**
 * Tier 1 tests for the `cron_state` migration (.kiro/specs/cron-state-migration-fix/).
 *
 * Pure DB tests — no network, no fake backends, no live daemon. Each test writes its own
 * database file under a fresh temp directory so the schema under test is exactly what the
 * test creates.
 */
import { describe, it, expect, afterEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { initDatabase } from '../../src/db.js';
import type { Database } from '../../src/db.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let cleanupFns: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanupFns) {
    try { fn(); } catch { /* ignore */ }
  }
  cleanupFns = [];
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'db-cron-migration-test-'));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.db');
}

/** Pre-migration `cron_state`: the three legacy columns, no `last_fired_at`. */
function createLegacyDatabase(dbPath: string): void {
  const conn = new BetterSqlite3(dbPath);
  try {
    conn.exec(`
      CREATE TABLE cron_state (
        name         TEXT PRIMARY KEY,
        paused       INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
    `);
  } finally {
    conn.close();
  }
}

/**
 * `cron_state` is a VIEW over a base table with the three legacy columns. `CREATE TABLE IF NOT
 * EXISTS cron_state` is then a no-op, and `ALTER TABLE cron_state ADD COLUMN` fails because a
 * view cannot take a column.
 */
function createViewSchemaDatabase(dbPath: string): void {
  const conn = new BetterSqlite3(dbPath);
  try {
    conn.exec(`
      CREATE TABLE cron_state_base (
        name         TEXT PRIMARY KEY,
        paused       INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE VIEW cron_state AS SELECT name, paused, updated_at FROM cron_state_base;
    `);
  } finally {
    conn.close();
  }
}

/** Column names reported by `PRAGMA table_info(cron_state)` over a fresh connection. */
function tableInfoColumnNames(dbPath: string): string[] {
  const conn = new BetterSqlite3(dbPath);
  try {
    const rows = conn.prepare<[], { name: string }>('PRAGMA table_info(cron_state)').all();
    return rows.map((r) => r.name);
  } finally {
    conn.close();
  }
}

function openAndTrack(dbPath: string): Database {
  const db = initDatabase(dbPath);
  cleanupFns.push(() => {
    try { void db.shutdown(); } catch { /* already closed */ }
  });
  return db;
}

describe('cron_state migration', () => {
  it('migrates a legacy cron_state database and leaves the cron statements working', () => {
    const dbPath = tempDbPath();
    createLegacyDatabase(dbPath);

    const db = openAndTrack(dbPath);

    expect(tableInfoColumnNames(dbPath)).toContain('last_fired_at');

    const nowS = Math.floor(Date.now() / 1000);
    expect(() => db.setLastFiredAt('my-cron', nowS)).not.toThrow();
    expect(() => db.getCronState('my-cron')).not.toThrow();
    expect(db.getCronState('my-cron')!.lastFiredAt).toBe(nowS);
  });

  it('leaves the column list unchanged when initDatabase is called a second time', () => {
    const dbPath = tempDbPath();
    createLegacyDatabase(dbPath);

    // First call migrates. Its handle stays open (Q3: second call in the same process).
    openAndTrack(dbPath);
    const columnsAfterFirst = tableInfoColumnNames(dbPath);

    expect(() => openAndTrack(dbPath)).not.toThrow();
    expect(tableInfoColumnNames(dbPath)).toEqual(columnsAfterFirst);
  });

  it('throws the SQLite error when ADD COLUMN fails because cron_state is a view', () => {
    const dbPath = tempDbPath();
    createViewSchemaDatabase(dbPath);

    expect(() => initDatabase(dbPath)).toThrow(/Cannot add a column to a view/);
  });
});
