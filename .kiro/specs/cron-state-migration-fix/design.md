# Design Document: Cron state migration fix

## Overview

The fix rewrites the `cron_state` migration inside the existing `initDatabase` (`src/db.ts`, used as `initDatabase(dbPath)` per `test/tier1/db-cron-last-fired.test.ts:7,25`) so it reads `PRAGMA table_info(cron_state)` (`TABLE_INFO_PRAGMA`) and runs `ADD_COLUMN_SQL` only when `Last_Fired_At` is absent, and so that any error from those two statements propagates out of `initDatabase` unchanged instead of being swallowed (see Q1). Everything outside that migration block in `initDatabase` keeps its current error handling (see Q4). Verification is a new Tier 1 test file `test/tier1/db-cron-migration.test.ts` with three tests: it opens a `Legacy_Schema_Database` and runs the migration through `initDatabase`, calls `initDatabase` a second time on the migrated file, and opens a `View_Schema_Database` to prove an `ALTER TABLE` failure propagates. The change is confined to the `cron_state` migration block in `src/db.ts`: no other schema change and no change to the table's other columns.

`TABLE_INFO_PRAGMA` and `ADD_COLUMN_SQL` are new module-level `const` strings in `src/db.ts`, placed where `CRON_STATE_MIGRATION` is today. The existing `const CRON_STATE_MIGRATION` (`src/db.ts:154-156`) and the comment above it (`src/db.ts:152-153`, which wrongly says SQLite 3.37+ supports `IF NOT EXISTS` on `ADD COLUMN`) are deleted, so `MALFORMED_MIGRATION_SQL` no longer exists in the code.

The change is split into 2 layers:

1. **Migration fix (C1)**: rewrite the `cron_state` migration block in `src/db.ts` — the only production file touched.
2. **Tier 1 verification (C2)**: new `test/tier1/db-cron-migration.test.ts` covering the reference scenario from `requirements.md`, the second-call case and error propagation.

### Key Design Decisions

- **PRAGMA-gated conditional `ALTER TABLE`**. `Cron_State_Migration` reads `TABLE_INFO_PRAGMA` and runs `ADD_COLUMN_SQL` only when `last_fired_at` is absent. Rejected: keeping `MALFORMED_MIGRATION_SQL` wrapped in error handling, because SQLite rejects `ADD COLUMN IF NOT EXISTS` outright and any wrapper would only re-hide the bug. Rejected: a migration-version table or checksum ledger, because the brief scopes the PR to one column in one table.
- **Errors propagate unchanged from the migration block only**. The swallowing `try`/`catch` around `db.exec(CRON_STATE_MIGRATION)` (`src/db.ts:176-182`) is removed, so any error from `TABLE_INFO_PRAGMA` or `ADD_COLUMN_SQL` propagates out of `initDatabase` with its original message (see Q1). Rejected: catch-and-log, because that is the defect that produced the 2026-12-16/17 crash window. Rejected: wrapping in `FatalError` or a new error class, because the brief asks only that errors propagate and introduces no new fixed message text. Rejected: changing error handling anywhere else in `initDatabase`, because see Q4.
- **Inline the check inside `initDatabase` rather than an exported helper or a new module**. The migration is one read plus one conditional statement and has no second caller; a new exported migration runner would add API surface the brief does not ask for. Rejected: a separate migrations module in `src/`, for the same reason.
- **The Tier 1 test builds the legacy fixture directly with `better-sqlite3`**. It creates the `Cron_State_Table` with the three pre-migration columns (`name`, `paused`, `updated_at`) before calling `initDatabase`, mirroring the temp-dir fixture style of `test/tier1/db-cron-last-fired.test.ts:22-31` (`mkdtempSync(join(tmpdir(), ...))`, cleanup in `afterEach`). Error propagation is tested with a `View_Schema_Database`: `cron_state` exists as a VIEW with the three legacy columns, so `CREATE TABLE IF NOT EXISTS` (`src/db.ts:174`) changes nothing, the pragma lists no `last_fired_at`, and `ADD_COLUMN_SQL` throws `Cannot add a column to a view` (checked against SQLite 3.37.2). Rejected: booting the daemon (Tier 2), because the brief asks for Tier 1 tests only.

| Component | Requirements | Files |
|---|---|---|
| C1 Cron_State_Migration fix | 1, 2 | `src/db.ts` (existing) |
| C2 Tier 1 migration test | 3 | `test/tier1/db-cron-migration.test.ts` [new] |

C1 lands first: C2 asserts behaviour that only exists after the migration is rewritten, so the test is written to fail against the current `src/db.ts` and pass after C1.

Data flow for the reference scenario:

```
Legacy_Schema_Database file -> initDatabase(dbPath) -> Table_Info_Check -> ADD_COLUMN_SQL
  -> db.setLastFiredAt('my-cron', nowS) -> db.getCronState('my-cron') completes without error
```

### Assumptions about existing code

- **A1**: `src/db.ts` contains the constant `CRON_STATE_MIGRATION` running `MALFORMED_MIGRATION_SQL` (`src/db.ts:154-156`), and `initDatabase` catches and ignores every error from it (`src/db.ts:176-182`), exactly as the product brief describes. Task 1.1 verifies this before editing.
- **A2**: `initDatabase` has the signature `initDatabase(dbPath: string): Database` with no further parameters (`src/db.ts:158`), matching the call `initDatabase(dbPath)` at `test/tier1/db-cron-last-fired.test.ts:25` where `dbPath` is a string. Task 1.1 verifies it.
- **A3**: the pre-migration `Cron_State_Table` has exactly three columns, `name`, `paused` and `updated_at`; `src/db.ts:144-148` shows the current four-column shape and the fixture drops `last_fired_at`. Task 1.1 verifies the shape against the current schema before the fixture is written.
- **A4**: the daemon's prepared cron statements that write and read `last_fired_at` are reached through the `Database` methods `setLastFiredAt(name, nowS)` and `getCronState(name)` (`src/db.ts:61,53`), which run the prepared statements `setLastFiredAtStmt` and `getCronStateStmt` (`src/db.ts:318,306`). Task 1.2 verifies this before writing the test.

## Architecture

```mermaid
flowchart TD
    A["initDatabase(dbPath)"] --> B["existing schema setup inside initDatabase (unchanged, see Q4)"]
    B --> C["Table_Info_Check: TABLE_INFO_PRAGMA on cron_state"]
    C -->|"error"| F["propagate the underlying error out of initDatabase, message unchanged"]
    C -->|"last_fired_at present"| D["no ALTER TABLE; continue"]
    C -->|"last_fired_at absent"| E["ADD_COLUMN_SQL"]
    E -->|"success"| D
    E -->|"error"| F
    D --> G["Database handle exposing the Cron_State_Accessors bound to last_fired_at"]
```

C1 owns everything inside `initDatabase` between the existing schema setup and the return of the `Database` handle; C2 consumes `initDatabase` from outside.

## Components and Interfaces

### C1. Cron_State_Migration fix in `src/db.ts` (Requirements: 1, 2)

Lives in `src/db.ts` (existing). Responsibility: rewrite the `cron_state` migration block inside `initDatabase` so the column is added only when missing and migration errors propagate out unchanged (see Q1, Q4). No public signature changes: the `Cron_State_Accessors` (`setLastFiredAt`, `getCronState`) and every other `Database` method already reference `last_fired_at` and keep working once the column exists (`test/tier1/db-cron-last-fired.test.ts:37-38`).

```typescript
// public surface, unchanged (A2; call shape per test/tier1/db-cron-last-fired.test.ts:7,25)
export function initDatabase(dbPath: string): Database;

// rewritten cron_state migration block inside initDatabase, in words:
//   const rows = db.prepare(TABLE_INFO_PRAGMA).all();   // rows expose a `name` field per column
//   if (!rows.some(r => r.name === 'last_fired_at')) db.exec(ADD_COLUMN_SQL);
//   no try/catch: any error from either statement propagates out of initDatabase
```

| Input (`TABLE_INFO_PRAGMA` outcome) | Result |
|---|---|
| lists `last_fired_at` | no `ALTER TABLE` runs; `initDatabase` continues and returns the `Database` (1.2, 1.3) |
| lists the table without `last_fired_at` | `ADD_COLUMN_SQL` runs once; column present when the call returns (1.1) |
| the pragma statement itself throws | the underlying error propagates out of `initDatabase` unchanged (2.1) |
| `ADD_COLUMN_SQL` throws | the underlying error propagates out of `initDatabase` unchanged (2.2) |

Pre-existing rows keep every original value; `ADD_COLUMN_SQL` adds the column with no default, so pre-existing rows read `last_fired_at` as `NULL`, which the `Cron_State_Accessors` already handle (`test/tier1/db-cron-last-fired.test.ts:47-49`).

### C2. Tier 1 migration test (Requirements: 3)

Lives in `test/tier1/db-cron-migration.test.ts` [new]. Responsibility: prove under `npm run test` that the migration adds the column to a `Legacy_Schema_Database` and that the `Cron_State_Accessors` then run on it without error. Pure DB test: no network, no real API tokens, no real Kiro, no fake backends, mirroring the setup style of `test/tier1/db-cron-last-fired.test.ts:22-31` (temp dir via `mkdtempSync`, cleanup via `afterEach`).

```typescript
// helpers [new] in test/tier1/db-cron-migration.test.ts
function createLegacyDatabase(dbPath: string): void;   // writes cron_state with the three legacy columns (A3), no last_fired_at
function createViewSchemaDatabase(dbPath: string): void; // writes a base table plus `CREATE VIEW cron_state AS SELECT name, paused, updated_at FROM <base table>`
function tableInfoColumnNames(dbPath: string): string[]; // reads TABLE_INFO_PRAGMA from a fresh better-sqlite3 connection
```

Tests (names identical in `tasks.md`):

- `migrates a legacy cron_state database and leaves the cron statements working` (3.1, 3.2): create a `Legacy_Schema_Database`, call `initDatabase(dbPath)`, assert `tableInfoColumnNames` lists `last_fired_at`, then call `db.setLastFiredAt('my-cron', nowS)` and `db.getCronState('my-cron')` and assert both complete without error — the reference scenario from `requirements.md`.
- `leaves the column list unchanged when initDatabase is called a second time` (3.3, covers 1.4): on a `Legacy_Schema_Database` already migrated by a first `initDatabase(dbPath)` call (first handle left open, per Q3), call `initDatabase(dbPath)` again on the same file, assert it does not throw, and assert `tableInfoColumnNames` is deep-equal to the list read after the first call.
- `throws the SQLite error when ADD COLUMN fails because cron_state is a view` (3.4, covers 2.2): create a `View_Schema_Database`, assert `() => initDatabase(dbPath)` `toThrow` with a message containing `Cannot add a column to a view`. `initDatabase` is synchronous, so this is a throw, not a rejected promise. A build that keeps a `try`/`catch` around the migration fails this test.

## Data Models

`cron_state` row (`Cron_State_Table`), post-migration shape. Only `last_fired_at` is added by this change; the other columns are untouched (brief, see Q4).

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `name` | TEXT | required | — | cron name, the key `getCronState` looks up (`src/db.ts:306-307`) |
| `paused` | INTEGER | required | — | pause flag, read back as a boolean by the `Database` methods (`src/db.ts:484`) |
| `updated_at` | INTEGER | required | — | row timestamp maintained by existing statements; the migration never writes it (`src/db.ts:310-324`) |
| `last_fired_at` | INTEGER | optional | `NULL` for rows that predate the migration | most recent fire, unix seconds (`setLastFiredAt(name, nowS)` at `src/db.ts:61`); read back as `lastFiredAt: number \| null` (`src/db.ts:484`) |

Backward compatibility: `ADD_COLUMN_SQL` adds the column with no default, so rows that existed before the migration read `last_fired_at` as `NULL`, which the `Cron_State_Accessors` already handle. A database that already has the column opens unchanged and without error (1.2), and a second `initDatabase` call on the same file in the same process is safe (see Q3, 1.4).

## Error Handling

| Component | Error condition | Behavior | Criterion |
|---|---|---|---|
| C1 | `TABLE_INFO_PRAGMA` throws while `Cron_State_Migration` runs | the swallowing `try`/`catch` is gone; the underlying error propagates out of `initDatabase` with its message unchanged | 2.1 |
| C1 | `ADD_COLUMN_SQL` throws while `Cron_State_Migration` runs | same propagation, message unchanged | 2.2 |
| C1 | any other error inside `initDatabase` | unchanged: the migration block is the only error-handling change (see Q4) | 2.3 |

No new error class and no new fixed message text is introduced (Key Design Decisions, Q1). Propagation is proven by `throws the SQLite error when ADD COLUMN fails because cron_state is a view`, which makes `ADD_COLUMN_SQL` fail with the real SQLite error instead of injecting a fake one. The `TABLE_INFO_PRAGMA` failure path (2.1) has no test: a pragma on a missing or view table does not throw, and the migration has no `try`/`catch` of its own for it, so one propagation test covers the shared code path.

## Testing Strategy

| Category | Component | Strategy | Framework |
|---|---|---|---|
| Migration adds the column to a legacy table and the `Cron_State_Accessors` then run without error | C2 | example-based Tier 1 test, temp-dir fixture per `test/tier1/db-cron-last-fired.test.ts:22-31` | vitest |
| Second `initDatabase` call on the same file is safe and the column list is unchanged | C2 | example-based Tier 1 test | vitest |
| `ADD_COLUMN_SQL` failure propagates out of `initDatabase` | C2 | example-based Tier 1 test on a `View_Schema_Database` | vitest |
| Regression guard on existing DB behaviour | C1 | existing tests `test/tier1/db.test.ts` and `test/tier1/db-cron-last-fired.test.ts` re-run unchanged | vitest |

Filesystem control: the test creates its database under a fresh `mkdtempSync(join(tmpdir(), ...))` directory and removes it in `afterEach`, the pattern already used at `test/tier1/db-cron-last-fired.test.ts:22-31`. No time, randomness or network seams are needed.

Commands:

- Full verification: `npm run typecheck` then `npm run test`.
- Focused run while iterating: `npx vitest run --project tier1 test/tier1/db-cron-migration.test.ts`.

## Requirements Traceability

| Requirement | Components |
|---|---|
| 1 | C1 |
| 2 | C1 |
| 3 | C2 |