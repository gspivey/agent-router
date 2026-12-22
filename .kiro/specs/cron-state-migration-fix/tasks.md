# Implementation Plan: Cron state migration fix

## Overview

Build bottom-up: verify the assumptions the design carries about `src/db.ts` and the legacy `cron_state` shape, rewrite the one migration block in `src/db.ts` (C1), then add the Tier 1 migration test (C2). C1 lands before C2 because C2 asserts behaviour that only exists after the migration is rewritten.

Rules for every task:

- Read `requirements.md` and `design.md` in full first; component ids (C1, C2) point into `design.md`.
- Language and style: TypeScript strict mode, ESM (`"type": "module"`), `better-sqlite3` synchronous access, vitest test files named `*.test.ts` (`.kiro/steering/tech.md`, `CLAUDE.md`).
- Checks before finishing a sub-task: `npm run typecheck` and `npm run test`; the whole existing test suite still passes, including the regression guards `test/tier1/db.test.ts` and `test/tier1/db-cron-last-fired.test.ts`.
- The new test is written to fail against the current `src/db.ts` (on a legacy database `initDatabase` throws `no such column: last_fired_at` when it prepares `getCronStateStmt` at `src/db.ts:306-308`, so the first test fails inside `initDatabase`; the view test fails because no error is thrown while the swallowing `try`/`catch` is in place) and passes after the C1 rewrite.
- No new runtime dependency; the change touches only the `cron_state` migration block of `src/db.ts` (see Q4) and the one new test file.
- The Tier 1 tests require no network access, no real API tokens and no real Kiro (`.kiro/steering/tech.md`).

## Tasks

- [ ] 1. Fix the `cron_state` migration and cover it with a Tier 1 test (C1, C2)
  - [x] 1.1 Rewrite the `cron_state` migration in `src/db.ts` (C1)
    - First verify assumptions A1, A2, A3 against the current code: read `src/db.ts` and confirm `CRON_STATE_MIGRATION` (`src/db.ts:154-156`) runs `MALFORMED_MIGRATION_SQL` and `initDatabase` catches and ignores every error from it (`src/db.ts:176-182`); confirm the signature `initDatabase(dbPath: string): Database`; confirm the three legacy `cron_state` columns are `name`, `paused` and `updated_at`. Record any deviation as a numbered assumption update before editing; make no other change here.
    - Then rewrite the migration block inside `initDatabase`: read `TABLE_INFO_PRAGMA`, run `ADD_COLUMN_SQL` only when the `TABLE_INFO_PRAGMA` listing does not include `last_fired_at`, and let any error from either statement propagate out of `initDatabase` unchanged — remove the swallowing `try`/`catch` rather than replacing it with another one (see Q1). Touch only this block; every other error-handling path inside `initDatabase` stays exactly as it is today (see Q4). `ADD_COLUMN_SQL` adds the column with no default, so pre-existing rows read `last_fired_at` as `NULL`.
    - Delete the constant `CRON_STATE_MIGRATION` (`src/db.ts:154-156`) and the comment above it (`src/db.ts:152-153`); add the two module-level constants that replace it, `TABLE_INFO_PRAGMA` (`PRAGMA table_info(cron_state)`) and `ADD_COLUMN_SQL` (`ALTER TABLE cron_state ADD COLUMN last_fired_at INTEGER`), in the same place.
    - New names: `TABLE_INFO_PRAGMA`, `ADD_COLUMN_SQL`
    - Depends on: none
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 2.1, 2.2, 2.3_
  - [x] 1.2 Add the Tier 1 migration test (C2)
    - Create `test/tier1/db-cron-migration.test.ts` with helpers `createLegacyDatabase(dbPath: string): void` and `tableInfoColumnNames(dbPath: string): string[]`, using the temp-dir fixture style of `test/tier1/db-cron-last-fired.test.ts:22-31` (`mkdtempSync(join(tmpdir(), ...))`, cleanup in `afterEach`) and a third helper `createViewSchemaDatabase(dbPath: string): void` that creates a base table plus `CREATE VIEW cron_state AS SELECT name, paused, updated_at FROM <base table>`. Verify A4 first: the `Cron_State_Accessors` are `db.setLastFiredAt` and `db.getCronState` (`src/db.ts:61,53`). Add the test `migrates a legacy cron_state database and leaves the cron statements working`: create a `Legacy_Schema_Database` whose `Cron_State_Table` has only `name`, `paused` and `updated_at`, call `initDatabase(dbPath)`, assert `tableInfoColumnNames(dbPath)` lists `last_fired_at`, then call `db.setLastFiredAt('my-cron', nowS)` and `db.getCronState('my-cron')` and assert both complete without error. Add the test `leaves the column list unchanged when initDatabase is called a second time`: on a `Legacy_Schema_Database` migrated by a first `initDatabase(dbPath)` call, call `initDatabase(dbPath)` again, assert it does not throw, and assert `tableInfoColumnNames(dbPath)` equals the list read after the first call. Add the test `throws the SQLite error when ADD COLUMN fails because cron_state is a view`: create a `View_Schema_Database` and assert `() => initDatabase(dbPath)` throws with a message containing `Cannot add a column to a view` (`initDatabase` is synchronous, so use `toThrow`). Run them under `npm run test` with no network access, no real API tokens and no real Kiro.
    - Creates: `test/tier1/db-cron-migration.test.ts`
    - New names: `createLegacyDatabase`, `tableInfoColumnNames`, `createViewSchemaDatabase`
    - Depends on: 1.1
    - _Requirements: 1.4, 2.2, 3.1, 3.2, 3.3, 3.4, 3.5_