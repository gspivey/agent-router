# Requirements Document: Cron state migration fix

## Introduction

Agent Router's `initDatabase` (exported from `src/db.ts`, called as `initDatabase(dbPath)` per `test/tier1/db-cron-last-fired.test.ts:7,25`) opens the SQLite database and runs the `cron_state` migration that adds the `last_fired_at` column. Databases created before that column existed crash-loop at startup with the error `no such column: last_fired_at`, observed from 2026-12-16 23:45 to 2026-12-17 02:37.

The cause is in `src/db.ts`: the constant `CRON_STATE_MIGRATION` runs `ALTER TABLE cron_state ADD COLUMN IF NOT EXISTS last_fired_at INTEGER` (`src/db.ts:154-156`), but SQLite has no `IF NOT EXISTS` for `ADD COLUMN`, so the statement throws a syntax error; and `initDatabase` wraps it in a `try`/`catch` that ignores every error (`src/db.ts:176-182`), so a pre-existing database never gets the column.

This fix rewrites the migration so it reads `PRAGMA table_info(cron_state)` and runs a plain `ALTER TABLE cron_state ADD COLUMN last_fired_at INTEGER` only when the column is missing; stops the migration from swallowing errors, so any error from the pragma or the `ALTER TABLE` statement propagates out of `initDatabase`; leaves a database that already has the column unchanged and opens without error; and adds Tier 1 tests in one new file for the old-schema path, the second-call case and error propagation. The change is confined to the `cron_state` migration block inside `initDatabase`: no other schema change and no change to the table's other columns.

Gaps in the code today:

1. **The migration statement is invalid SQLite.** `CRON_STATE_MIGRATION` (`src/db.ts:154-156`) runs `MALFORMED_MIGRATION_SQL`; SQLite rejects `ADD COLUMN IF NOT EXISTS` with a syntax error, so the statement never succeeds.
2. **Migration errors are swallowed.** `initDatabase` catches and ignores every error from the migration (`src/db.ts:176-182`), so a pre-existing database never gets the `last_fired_at` column and `initDatabase` itself then throws `no such column: last_fired_at` when it prepares `getCronStateStmt` (`src/db.ts:306-308`).
3. **No test covers the old-schema path.** The existing Tier 1 test `test/tier1/db-cron-last-fired.test.ts` only calls `initDatabase` on a freshly created database file; no test opens a database whose `cron_state` table predates `last_fired_at`.

Reference scenario (the acceptance case the Tier 1 test uses): a test creates a temporary database file whose `cron_state` table has only the three pre-migration columns (`name`, `paused`, `updated_at` — no `last_fired_at`), calls `initDatabase(dbPath)`, then calls `db.setLastFiredAt('my-cron', nowS)` and `db.getCronState('my-cron')`: `TABLE_INFO_PRAGMA` lists `last_fired_at`, and both calls complete without error.

Verified against `src/db.ts` in this repository: `CRON_STATE_MIGRATION` at `src/db.ts:154`, the swallowing `try`/`catch` at `src/db.ts:176-182`, and the `Database` methods `getCronState` and `setLastFiredAt` at `src/db.ts:53,61`.

### Product decisions, binding on this spec

1. **Conditional migration via a PRAGMA check.** The migration detects the column by reading `PRAGMA table_info(cron_state)` and runs a plain `ALTER TABLE` only when the column is absent, because SQLite has no `IF NOT EXISTS` for `ADD COLUMN`. This rules out keeping the malformed statement and wrapping it in error handling, and rules out any migration strategy beyond this one table and column.
2. **Errors propagate unchanged.** The brief requires that any error from the pragma or the `ALTER TABLE` statement "propagates out of `initDatabase`"; the fix drops the swallowing `try`/`catch` instead of introducing a new error class or fixed message text.

## Glossary

- **Agent_Router**: the single-user TypeScript daemon described in `.kiro/steering/product.md`; the product whose startup behaviour this spec fixes.
- **initDatabase**: the existing function exported from `src/db.ts` that opens a database file at a given path and initialises the schema; used as `initDatabase(dbPath)` returning a `Database` (`test/tier1/db-cron-last-fired.test.ts:7,25`).
- **Database**: the interface exported from `src/db.ts` returned by `initDatabase`; it exposes the cron accessors `getCronState` and `setLastFiredAt` (`src/db.ts:53,61`).
- **Cron_State_Table**: the SQLite table `cron_state` holding per-cron scheduling state; its pre-migration shape has three columns (`name`, `paused`, `updated_at`) and no `last_fired_at` column.
- **Last_Fired_At**: the `INTEGER` column `last_fired_at` on Cron_State_Table, written by `setLastFiredAt` with a unix-seconds value and read back by `getCronState`; added by this fix's migration when absent.
- **Cron_State_Migration**: the migration inside `initDatabase` named `CRON_STATE_MIGRATION` (`src/db.ts:154`); this spec rewrites it and is the only part of `initDatabase` whose error handling changes.
- **Table_Info_Check**: the read of `PRAGMA table_info(cron_state)` that Cron_State_Migration uses to decide whether Last_Fired_At already exists.
- **Cron_State_Accessors**: the `Database` methods `setLastFiredAt` and `getCronState` (`src/db.ts:61,53`), the daemon's prepared cron statements that write and read Last_Fired_At.
- **Legacy_Schema_Database**: NEW a database file whose Cron_State_Table lacks Last_Fired_At, created by the tests in `test/tier1/db-cron-migration.test.ts`.
- **View_Schema_Database**: NEW a database file in which `cron_state` is a SQLite VIEW over a table, with the three legacy columns `name`, `paused` and `updated_at` and no `last_fired_at`, so `CREATE TABLE IF NOT EXISTS` changes nothing and `ADD_COLUMN_SQL` fails with `Cannot add a column to a view`; created by the tests in `test/tier1/db-cron-migration.test.ts`.
- **Tier_1_Tests**: unit tests in `test/tier1/`, run by `npm run test` (`package.json`).

## Constants

| Name | Value | Meaning |
|---|---|---|
| `MALFORMED_MIGRATION_SQL` | `ALTER TABLE cron_state ADD COLUMN IF NOT EXISTS last_fired_at INTEGER` | The current invalid statement in Cron_State_Migration (`src/db.ts:154-156`); the statement this fix replaces. The existing constant `CRON_STATE_MIGRATION` that holds it, and its comment at `src/db.ts:152-153`, are deleted. |
| `ADD_COLUMN_SQL` | `ALTER TABLE cron_state ADD COLUMN last_fired_at INTEGER` | A new module-level constant in `src/db.ts`: the plain statement Cron_State_Migration runs only when the Table_Info_Check shows Last_Fired_At is missing. |
| `TABLE_INFO_PRAGMA` | `PRAGMA table_info(cron_state)` | A new module-level constant in `src/db.ts`: the read Cron_State_Migration performs to decide whether Last_Fired_At exists. |

## Assumptions and Decisions

Each entry records a question asked while writing this spec, the choice taken and where it
came from. `assumption` means nobody answered: the default was taken and must be confirmed
before implementation.

```text
Q1 [assumption] What should initDatabase do when the pragma or the ALTER TABLE fails? Chosen (A): propagate the underlying error out of initDatabase unchanged — the brief says errors "propagate out of initDatabase" and asks for no new error class or message text.
Q2 [assumption] Do the cron fires missed during the 2026-12-16/17 crash window need any recovery? Chosen (A): No — the PR only adds the column; missed fires stay lost.
Q3 [assumption] What does "calling initDatabase again on the same file is safe" mean? Chosen (A): Two initDatabase calls in one process against the same file.
Q4 [assumption] Should error propagation stop only in the cron_state migration, or across all of initDatabase? Chosen (A): Only the cron_state migration block stops swallowing errors; every other error-handling path in initDatabase stays exactly as it is today.
```

## Requirements

### Requirement 1: Conditional `cron_state` migration

**User Story:** As an operator, I want the daemon to add the `last_fired_at` column to an existing database only when it is missing, so that old databases start cleanly and current databases are untouched.

#### Acceptance Criteria

1. WHEN `initDatabase` is called on a database file whose Cron_State_Table lacks Last_Fired_At, THE Agent_Router SHALL run `ADD_COLUMN_SQL` so that the column exists when the call returns.
2. WHEN `initDatabase` is called on a database file whose Cron_State_Table already has Last_Fired_At, THE Agent_Router SHALL leave Cron_State_Table unchanged and return without throwing.
3. THE Agent_Router SHALL decide between criteria 1.1 and 1.2 by reading `TABLE_INFO_PRAGMA`, running no `ALTER TABLE` statement when Table_Info_Check reports Last_Fired_At present.
4. WHERE `initDatabase` has already been called once on a database file, THE Agent_Router SHALL complete a second call on the same file in the same process without throwing and leave the schema unchanged (see Q3).

### Requirement 2: Migration errors propagate

**User Story:** As an operator, I want a failed `cron_state` migration to surface instead of being ignored, so that a broken database never runs in a half-migrated state.

#### Acceptance Criteria

1. IF the read of `TABLE_INFO_PRAGMA` fails while Cron_State_Migration runs, THEN `initDatabase` SHALL propagate the underlying error out of the function without catching it (see Q1).
2. IF `ADD_COLUMN_SQL` fails while Cron_State_Migration runs, THEN `initDatabase` SHALL propagate the underlying error out of the function without catching it (see Q1).
3. THE Agent_Router SHALL limit this change in error handling to Cron_State_Migration, leaving every other error-handling behaviour inside `initDatabase` exactly as it is today (see Q4).

### Requirement 3: Tier 1 migration test

**User Story:** As a maintainer, I want a Tier 1 test that opens an old-schema database file and runs the migration, so that the crash-loop cause stays fixed under `npm run test`.

#### Acceptance Criteria

1. THE Agent_Router's Tier_1_Tests SHALL include a test in `test/tier1/db-cron-migration.test.ts` that creates a Legacy_Schema_Database whose Cron_State_Table has only the three pre-migration columns, calls `initDatabase` on it, and asserts that `TABLE_INFO_PRAGMA` lists `last_fired_at`.
2. THE Agent_Router's Tier_1_Tests SHALL include in that test calls to the Cron_State_Accessors `db.setLastFiredAt` and `db.getCronState` on the migrated database and assert both complete without error.
3. THE Agent_Router's Tier_1_Tests SHALL include a test named `leaves the column list unchanged when initDatabase is called a second time` in `test/tier1/db-cron-migration.test.ts` that calls `initDatabase` a second time on the file migrated by the test in criterion 3.1 and asserts that the second call does not throw and that the column names listed by `TABLE_INFO_PRAGMA` are identical to those listed after the first call (covers 1.4).
4. THE Agent_Router's Tier_1_Tests SHALL include a test named `throws the SQLite error when ADD COLUMN fails because cron_state is a view` in `test/tier1/db-cron-migration.test.ts` that creates a View_Schema_Database, calls `initDatabase` on it, and asserts that the call throws an error whose message contains `Cannot add a column to a view` (covers 2.2); because `initDatabase` is synchronous, the assertion is `toThrow`, not a rejected promise.
5. THE Agent_Router's Tier_1_Tests SHALL run the tests under `npm run test` with no network access, no real API tokens and no real Kiro.

## Scope

### In scope (this version)

- Rewrite Cron_State_Migration to check `TABLE_INFO_PRAGMA` and run `ADD_COLUMN_SQL` only when Last_Fired_At is missing.
- Propagate `TABLE_INFO_PRAGMA` and `ADD_COLUMN_SQL` failures out of `initDatabase` unchanged, confined to the Cron_State_Migration block.
- Tier 1 tests in `test/tier1/db-cron-migration.test.ts` covering migration of a Legacy_Schema_Database, the Cron_State_Accessors on it, a second `initDatabase` call, and error propagation from a View_Schema_Database.

### Out of scope

- Any other schema change: the brief limits the PR to the `last_fired_at` column.
- Changing the other columns of Cron_State_Table: explicitly excluded by the brief.
- Recovery of cron fires missed during the 2026-12-16/17 crash window: the PR only adds the column; missed fires stay lost (see Q2).
- Tier 2 daemon-boot tests: the brief asks for Tier 1 tests only.
- Error-handling changes anywhere in `initDatabase` outside Cron_State_Migration: see Q4.