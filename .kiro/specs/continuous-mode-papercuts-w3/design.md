# Design Document: Continuous Mode Papercuts W3

## Overview

This wave keeps the continuous queue moving when the disk is low or the usage quota is exhausted, and stops finished sessions from filling the disk. It adds a disk check before every spawn with a held run phase, a cleanup of `target/` and `node_modules/` after every session end, one strict ROADMAP grammar with a continuous-run stop on cron pause, and parking of a session whose agent stream reports an exhausted quota. It adds no database table; the one new persisted field is `parked_until` in `meta.json`.

It ships as thirteen pull requests in the brief's order, each one scoped to a single self-contained change: (1) the disk check and its config (C1), (2) the `disk_low` hold of a continuing run (C2), (3) the hold at `startRun` and its `ls` display (C2), (4) the cleanup function (C3), (5) cleanup at the timeout, grace-expiry and subprocess-exit end paths (C3), (6) cleanup at the terminate, shutdown and failed-resume end paths (C3), (7) the ROADMAP grammar (C4), (8) cron pause and run state (C5), (9) the parking helpers and the timer guards (C6), (10) parking with its wake (C6, C7), (11) the `usage_limit` end when a wake fails (C7), (12) the restart re-arm of a parked session (C7), (13) cron guard and `ls` for parked sessions (C8). Waves 1 and 2 are merged first; this design names them in prose only.

### Key Design Decisions

- **The disk check reads the agent-runs directory, from the config at call time.** Before a spawn there is no session and no `worktree_path`, and the agent clones live under `reaper.agentRunsDir` (`src/config.ts:737`, `~` expanded at `:779`), so `ContinuousRunner` reads `getConfig().reaper.agentRunsDir` and `getConfig().minFreeDiskGb` on every check, as it already reads the repo config, and a hot reload applies. No new runner dependency carries the path. Rejected: the registered `worktree_path`, which does not exist yet.
- **A held run is a run phase.** `disk_low` joins `ContinuousRunPhase`; the re-check timer lives in the existing `pendingTimers` map, so `shutdown()` already clears it and `requestStop` clears it with one more branch. Every resume calls `_continueRun(repo, { retry: true })`, the call the backoff retry already uses, so a held run never trips `no_progress`. No other state is stored for a hold.
- **One notification per hold, through the notify relay.** A held run has no session stream. `ContinuousRunnerDeps` gains `notifyHold`, and `src/notify.ts` gains `sendRunHeldNotification` next to `sendRunStoppedNotification` (same URL, best-effort, not filtered by `events`). A flag on the run state makes re-checks that still find the disk low log at info level without notifying again.
- **The one-shot path skips and logs.** A spawn on a full disk is the failure this check exists to prevent, so the one-shot fire creates no session and records no last-fired time; it has no run to hold.
- **Cleanup is one fire-and-forget asynchronous removal after the kill, at every end path.** `cleanBuildOutputs` is asynchronous (`fs.promises.rm`, never `fs.rmSync`, which would block the daemon's one event loop for the minutes a 10 to 22 GiB delete takes) and is started from a private session-manager function as the last step of each end path, after the agent process is dead, so nothing writes into `target/` while it is deleted. The end path never awaits it (errors are logged, at most one removal runs at a time per clone), and `shutdown()` does not wait for it either: an abandoned removal is safe because it is idempotent. The end path tells the cleanup that the session is ending (`{ ending: true }`), so it runs even when the terminal meta write failed on a full disk. There is no scheduled task.
- **The cleanup guard compares against the realpath of the agent-runs directory.** `isStrictChild(target, resolvedParent)` (`src/reaper.ts:48`) calls `fs.realpathSync(target)` and requires `resolvedParent` to be realpath'd already, so `cleanBuildOutputs` resolves the agent-runs directory once per call. A symlinked agent-runs directory (for example `~/agent-runs` pointing at another disk) therefore works. `isStrictChild` returns `false` for a missing path and throws on other errors, so a missing `target/` is detected first with `lstat` and skipped quietly.
- **`parseRoadmap` keeps its return type.** It stays `RoadmapTask[]` and takes an optional logger for the grammar warning; callers (`src/continuous-runner.ts:244, 368`) compile unchanged. Item ids still come from the `### <id>.` heading (wave 2), not from the checkbox line, so ids with a letter suffix (`151a`) are unaffected.
- **Parking suspends timers by a guard, not by clearing once.** `startNotificationConsumer` calls `resetInactivityTimer` on every notification (`src/session-mgr.ts:953`), including the quota event itself, so clearing the timers once would be undone by the next frame. The in-memory flag `parkedUntil` on the per-session state makes `resetInactivityTimer`, `enforceMaxLifetime` and the wave 1 turn-end arming function return at once, and the consumer parks before it calls `resetInactivityTimer`.
- **`parked_until` in `meta.json` is `number | null`.** `SessionMeta` follows the `shutdown_at?: number | null` convention (`src/session-files.ts`), so clearing it is `updateMeta(id, { parked_until: null })` under `exactOptionalPropertyTypes`.
- **Parking composes with restart resume.** `resumeSessions()` skips both timer calls for a parked session and arms the wake timer from `parked_until`, and skips the router resume prompt, because the session is waiting, not interrupted.

| Component | Requirements | Files |
|---|---|---|
| C1 Disk check and config | 1.1, 1.7, 1.8, 1.9, 1.10 | `src/disk-preflight.ts` [new], `src/config.ts`, `src/index.ts` |
| C2 Runner disk hold | 1.1, 1.2-1.6, 1.11-1.13 | `src/continuous-runner.ts`, `src/notify.ts`, `src/run-state-label.ts` [new], `bin/agent-router.ts`, `src/index.ts` |
| C3 Build cleanup | 2 | `src/build-cleanup.ts` [new], `src/session-mgr.ts`, `src/index.ts` |
| C4 ROADMAP grammar | 3.1-3.3, 3.7 | `src/roadmap.ts`, `src/continuous-runner.ts` |
| C5 Cron pause and run state | 3.4-3.6 | `src/continuous-runner.ts`, `src/cli-server.ts`, `bin/agent-router.ts` |
| C6 Parking | 4.1-4.5, 4.14, 5.2 | `src/parking.ts` [new], `src/session-files.ts`, `src/session-mgr.ts` |
| C7 Wake, restart and failure | 4.6-4.9, 4.13, 4.15-4.18 | `src/session-mgr.ts` |
| C8 Cron guard and ls | 4.10-4.12 | `src/cron-guard.ts`, `src/ls-pagination.ts`, `bin/agent-router.ts` |

Requirement 5 spans C1, C2 and C6. Order: C1 before C2; C3's function (pull request 4) before its call sites (5, 6); C3's `cleanSessionBuildOutputs` (pull request 5) before C7's `endSessionUsageLimit`; C2's `runStateLabel` (pull request 3) before C5; C4 is independent; the C6 helpers and guards (pull request 9) before parking and wake (pull request 10), so a session is never parked without a wake callback, and before C8.

Data flow for the reference scenario: `startRun` -> C1 `checkDiskSpace` (low) -> C2 phase `disk_low`, one notification -> timer -> `_continueRun(repo, { retry: true })` -> C1 (ok) -> session -> session ends -> C3 `cleanBuildOutputs` -> a later session gets a quota event -> C6 parks -> C7 wake timer -> `injectPrompt` reset text.

### Assumptions about existing code

- **A1**: `isStrictChild(target: string, resolvedParent: string): boolean` is exported from `src/reaper.ts:48`; it calls `fs.realpathSync(target)`, returns `false` on `ENOENT`, rethrows other errors, and expects `resolvedParent` already realpath'd. `ReaperConfig.agentRunsDir` is set in `validateConfig` (`src/config.ts:737-787`, default `~/agent-runs`).
- **A2**: `startRun` (`src/continuous-runner.ts:333`) counts unchecked tasks from the ROADMAP at `:368` and calls `sessionMgr.createSession` at `:397`; `_continueRun(repo: string, opts: { retry?: boolean } = {})` is a closure at `:183` with its collision check at `:274` and `state.phase = 'spawning'` at `:281`. Wave 2 changes both to pick an item; this wave adds its gate beside theirs.
- **A3**: `requestStop(repo)` throws when the run is missing or stopped (`src/continuous-runner.ts:479-484`) and stops at once only for phase `pending` (`:490`); `shutdown()` clears every entry of `pendingTimers`.
- **A4**: `ContinuousRunnerDeps.notify` is `(repo, stopReason: ContinuousRunStopReason, lastSessionId) => void` (`src/continuous-runner.ts:133`) and `sendRunStoppedNotification` is in `src/notify.ts`.
- **A5**: `createSessionManager` is at `src/session-mgr.ts:469`; `startNotificationConsumer` (`:948`) calls `resetInactivityTimer` (`:822`) before it translates each notification, `translateNotification` (`:443`) reads `params.type`; `enforceMaxLifetime` is at `:1089`; `clearSessionTimers` is at `:803`.
- **A6**: `removeSessionWorktree` (`src/session-mgr.ts:704`) is called at `:927` (inactivity, kill at `:933`), `:1071` (subprocess exit), `:1128` (maximum lifetime, kill at `:1134`), `:1513` (grace expiry), `:1538` (`terminateSession`, kill at `:1546`), `:1796` (idle shutdown) and `:1885` (busy shutdown); `abandonOnRestart` is at `:724`.
- **A7**: `resumeSessions()` calls `resetInactivityTimer` and `enforceMaxLifetime` at `src/session-mgr.ts:1723-1724` and injects `ROUTER_RESUME_PROMPT` for a `shutdown_at` session at `:1729-1736`.
- **A8**: `cron_pause` and `cron_list` are handlers in `src/cli-server.ts:302-345`; `cmdCron` is at `bin/agent-router.ts:843`; `cmdLs` builds its rows at `bin/agent-router.ts:402-470` and `renderContinuousRuns` at `:373`.
- **A9**: `canCronRefire` (`src/cron-guard.ts:33-41`) allows `failed` only with a timeout reason; `isRepeatedFailure` counts the newest three `failed` sessions.
- **A10**: `fs.statfsSync(path)` returns an object with numeric `bavail` and `bsize` (Node 20); `ACPNotification` is `{ method: string; params: unknown }` (`src/acp.ts:6`).
- **A11**: `createSessionManager` has about 98 call sites in tests; `worktreeManager?` is an optional dependency that makes `removeSessionWorktree` a no-op when absent.
- **A12**: Notifications that the agent emits before it answers `session/load` are handed to the consumer before the `loadSession` promise resolves: `NotificationQueue` (`src/acp.ts:143`) pushes each one as its stdout line is parsed, the consumer loop has no `await` between notifications, and the response is a separate later stdout line. So clearing `replaying` when the load settles cannot let a queued replay through; the test `testReplayedQuotaEventDuringLoadParksNothing` emits the notification before it resolves the fake load.

## Architecture

```mermaid
graph TD
    CFG["config: minFreeDiskGb, reaper.agentRunsDir"] --> C1["C1 checkDiskSpace"]
    C1 --> C2["C2 runner: disk_low hold, notifyHold"]
    C1 --> ONE["one-shot cron: skip and log"]
    SM["session-mgr end paths"] -->|"after kill"| C3["C3 cleanBuildOutputs"]
    C3 -->|"isStrictChild(realpath agentRunsDir)"| RP["reaper.ts"]
    RM["parseRoadmap strict grammar"] --> C2
    CP["cron_pause"] --> C5["C5 stopRunForPausedCron"]
    NC["startNotificationConsumer"] -->|"quota/status_update"| C6["C6 parkedUntilFrom, park"]
    C6 --> C7["C7 wake timer, injectPrompt, usage_limit end"]
```

## Components and Interfaces

### C1. Disk check and config (Requirements: 1.1, 1.7, 1.8, 1.9, 1.10)

`src/disk-preflight.ts` [new]; `src/config.ts`; `src/index.ts`.

```typescript
export const DEFAULT_MIN_FREE_DISK_GB = 20;
export const BYTES_PER_GIB = 1_073_741_824;
export const DISK_RECHECK_INTERVAL_S = 600;
export type DiskCheck =
  | { ok: true }
  | { ok: false; availableGb: number | null; thresholdGb: number; error?: string };   // availableGb is null and error set when the free space cannot be read
export type StatfsFn = (dir: string) => { bavail: number; bsize: number };   // fs.statfsSync satisfies it

export function checkDiskSpace(deps: {
  dir: string; minFreeDiskGb: number; statfs: StatfsFn; log: Logger;
}): DiskCheck;

export function skipOneShotForDisk(deps: {
  dir: string; minFreeDiskGb: number; statfs: StatfsFn; log: Logger; repo: string;
}): boolean;
```

`checkDiskSpace` returns `{ ok: true }` when `minFreeDiskGb` is `0`; otherwise it calls `statfs(dir)`, computes `bavail * bsize`, and returns `{ ok: false, availableGb, thresholdGb }` when that is below `minFreeDiskGb * BYTES_PER_GIB`; `availableGb` is in gibibytes rounded down to two decimals (19.99 GiB free is `19.99`, never `20`). When `statfs` throws `ENOENT` it retries with `path.dirname(dir)`, up to the filesystem root, because a directory that does not exist yet lives on the filesystem of its nearest existing ancestor and the check is not skipped; when `statfs` throws any other error, or every ancestor fails, it returns `{ ok: false, availableGb: null, thresholdGb, error }` with the error message (Q6: an unreadable disk counts as failed, not as fine). `skipOneShotForDisk` calls it and, on a failed check, logs `log.warn('one-shot cron skipped: disk low or unreadable', { repo, availableGb, thresholdGb, error })` and returns `true`. `AgentRouterConfig` gains the optional `minFreeDiskGb?: number` (optional so the typed config literals of existing tests keep compiling; `validateConfig` always sets it, and the runner and the one-shot path read `config.minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB`); `validateConfig` sets it from the top-level key or to `DEFAULT_MIN_FREE_DISK_GB`, throws `Invalid "minFreeDiskGb": must be a number at or above 0` for a negative or non-number value, and does not list it in `RESTART_REQUIRED_FIELDS`, so a hot reload applies. `README.md` documents the key beside `reaper`. `setupCronJobs` (`src/index.ts:227`) gains a `getConfig: () => AgentRouterConfig` dependency, fed from `configHolder` (`src/index.ts:521`), and its cron callback (`:243`) passes `getConfig()` instead of the startup `config`, so a hot-reloaded `minFreeDiskGb` reaches crons registered at startup. In `handleCronFire` (`src/index.ts:256`) the one-shot branch calls `skipOneShotForDisk` with `config.reaper.agentRunsDir`, `config.minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB` and `fs.statfsSync` before it creates a session, and returns when it is `true`.

| Input | Result |
|---|---|
| `minFreeDiskGb` `0` | `{ ok: true }`, `statfs` not called. |
| 30 GiB free, threshold 20 | `{ ok: true }`. |
| 5 GiB free, threshold 20 | `{ ok: false, availableGb: 5, thresholdGb: 20 }`. |
| `statfs` throws `ENOENT` for the directory | Its nearest existing ancestor is read instead; the threshold applies to that. |
| `statfs` throws `EACCES`, or every ancestor fails | `{ ok: false, availableGb: null, thresholdGb: 20, error }`: the runner holds, the one-shot fire is skipped. |
| 19.99 GiB free, threshold 20 | `{ ok: false, availableGb: 19.99, thresholdGb: 20 }`. |
| One-shot fire, 5 GiB free | Warning logged, returns `true`, no session. |
| `minFreeDiskGb` omitted from the config | `validateConfig` result has `20`. |
| `minFreeDiskGb` `-1` | `FatalError` with the exact message. |

Tests: `test/tier1/disk-preflight.test.ts`: `testCheckDiskSpaceOkAboveThreshold`, `testCheckDiskSpaceLowBelowThreshold`, `testCheckDiskSpaceZeroDisables`, `testCheckDiskSpaceMissingDirUsesNearestAncestor`, `testCheckDiskSpaceStatfsErrorIsFailed`, `testCheckDiskSpaceRoundsAvailableDown`, `testSkipOneShotForDiskLogsAndSkips`, `testSkipOneShotForDiskSkipsWhenUnreadable`, `testSkipOneShotForDiskProceedsWhenOk`, `testPropertyDiskThreshold`. `test/tier1/validate-config-disk.test.ts` [new]: `testMinFreeDiskGbDefaultsTo20`, `testMinFreeDiskGbZeroKept`, `testMinFreeDiskGbRejectsNegative`, `testMinFreeDiskGbIsReloadable`. The call from `handleCronFire` is not unit-tested (shortcut: `src/index.ts` starts the daemon when imported; `skipOneShotForDisk` carries the logic).

### C2. Runner disk hold (Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.11, 1.12, 1.13)

`src/continuous-runner.ts`, `src/notify.ts`, `src/run-state-label.ts` [new], `bin/agent-router.ts`, `src/index.ts`.

```typescript
// src/continuous-runner.ts
export type ContinuousRunPhase = ... | 'disk_low';          // existing union plus one value
// ContinuousRunDTO gains: phase?: 'disk_low';
// ContinuousRunnerDeps gains:
statfs?: StatfsFn;                                           // default fs.statfsSync; tests inject
notifyHold?: (repo: string, hold: { reason: 'disk_low'; availableGb: number | null; thresholdGb: number; error?: string }) => void;
// ContinuousRunState gains: disk_low_seen: boolean

// src/notify.ts
export interface RunHeldPayload {
  event: 'continuous_run_held'; repo: string; hold_reason: 'disk_low';
  available_gb: number | null; threshold_gb: number; error?: string; held_at: number;
}
export function sendRunHeldNotification(deps: { config: NotifyOnSessionEndConfig; repo: string; availableGb: number | null; thresholdGb: number; error?: string; log: Logger; now?: () => number; fetch?: typeof globalThis.fetch }): Promise<void>;

// src/run-state-label.ts
export function runStateLabel(run: { status: 'running' | 'stopped'; phase?: string; stop_reason?: string } | null | undefined): string;
export function continuousRunStopLabel(run: { phase?: string; stop_reason?: string }): string;
```

The gate runs in `_continueRun` after the collision check and before `state.phase = 'spawning'`, and in `startRun` after `runs.set(repo, state)` and before `createSession`. It reads `getConfig().minFreeDiskGb ?? DEFAULT_MIN_FREE_DISK_GB` first and, only when that is above 0, reads `getConfig().reaper.agentRunsDir` and calls `checkDiskSpace({ dir, minFreeDiskGb, statfs, log })`; with `0` the gate passes without touching `reaper`, so a test fixture that casts a partial config without `reaper` still works. On `{ ok: true }` it remembers `resumedFromHold = state.disk_low_seen`, sets `state.disk_low_seen = false`, and continues; the `Continuous runner: next session started` log line of `_continueRun` gains the field `resumed_from_disk_hold: true` when `resumedFromHold` was set, because the spawn trigger is logged as `retry` after a hold. `startRun` has no such field: a run starts with `disk_low_seen` false, and a run held at `startRun` is resumed through `_continueRun`. On `{ ok: false }` it calls the private `_holdForDisk(repo, state, check)`: `state.phase = 'disk_low'`; when `disk_low_seen` is `false` it sets it `true`, logs `log.warn('Continuous runner: spawn held, disk low or unreadable', { repo, availableGb, thresholdGb, error })` and calls `notifyHold`; otherwise it logs the same message at `info` and sends nothing; it stores `setTimeout(() => { void _continueRun(repo, { retry: true }); }, DISK_RECHECK_INTERVAL_S * 1000)` in `pendingTimers` and returns (`startRun` returns normally, the run stays `running`). `requestStop` treats phase `disk_low` like `pending`: it clears the timer in `pendingTimers` and calls `_stopRun(repo, 'operator_request')` at once. `listRuns` sets `dto.phase = 'disk_low'` only when `state.status === 'running' && state.phase === 'disk_low'`, because `_stopRun` does not reset `phase`. `sendRunHeldNotification` posts `RunHeldPayload` like `sendRunStoppedNotification`. In `src/index.ts`, `createContinuousRunner` receives `notifyHold: (repo, hold) => { ... void sendRunHeldNotification({ config: notifyConfig, repo, availableGb: hold.availableGb, thresholdGb: hold.thresholdGb, ...(hold.error !== undefined ? { error: hold.error } : {}), log }); }` guarded by `configHolder.current.notifyOnSessionEnd`, as `notify` is. `runStateLabel` returns `-` for `null`, `disk_low` for a running run in that phase, `running` for another running run, and `stopped (<stop_reason>)` (or `stopped`) for a stopped run; `continuousRunStopLabel` returns `stop_reason`, else `disk_low` for that phase, else `''`; `renderContinuousRuns` in `bin/agent-router.ts` uses it for its stop-reason column and `ContinuousRunDTOLike` gains `phase?: string`.

| Input | Result |
|---|---|
| Disk low at `startRun` | Run recorded `running`, phase `disk_low`, no session, one notification, one timer. |
| Re-check, disk now ok | `_continueRun(repo, { retry: true })` creates the session; no `no_progress` stop. |
| Re-check, disk still low | Phase `disk_low` again, one info log, no second notification. |
| Disk low again after a successful spawn | A new hold: one new notification. |
| `statfs` fails for the directory and every ancestor | Held like a low disk; one notification with `available_gb` null and the error. |
| Spawn after a hold | The spawn log of `_continueRun` carries `resumed_from_disk_hold: true`. |
| `minFreeDiskGb` `0` | The gate passes; `reaper.agentRunsDir` is not read. |
| `requestStop` while held | Timer cleared, run stopped `operator_request`. |
| `shutdown()` while held | Timer cleared. |
| `listRuns` for a run stopped while held | No `phase` field. |

Tests: `test/tier1/continuous-runner-disk.test.ts` [new]: `testRunnerHoldsOnLowDiskInContinueRun`, `testRunHeldAtStartRunResumesWithoutNoProgress`, `testStillLowDiskReChecksWithoutSecondNotification`, `testLowDiskAfterRecoveryNotifiesAgain`, `testRequestStopWhileHeldStopsAtOnce`, `testShutdownClearsHeldTimer`, `testListRunsPhaseOnlyWhileHeld`, `testHoldNotifiesOnce`, `testRecheckResumesWithoutNoProgress`, `testStartRunLowDiskCreatesNoSession`, `testRunnerHoldsWhenStatfsFails`, `testResumedSpawnLogsDiskHold`, `testGateSkipsReaperConfigWhenDisabled`. `test/tier1/notify.test.ts`: `testSendRunHeldNotificationPostsPayload`, `testHoldNotificationCarriesStatfsError`. `test/tier1/run-state-label.test.ts` [new]: `testRunStateLabelCases`, `testContinuousRunStopLabelShowsDiskLow`.

### C3. Build cleanup (Requirements: 2.1-2.11)

`src/build-cleanup.ts` [new]; `src/session-mgr.ts`; `src/index.ts`.

```typescript
export const BUILD_OUTPUT_DIRS: readonly string[] = ['target', 'node_modules'];
export interface BuildCleanupDeps {
  worktreePath: string; agentRunsDir: string; log: Logger;
  isStrictChild?: (target: string, resolvedParent: string) => boolean;   // default from src/reaper.ts
}
export function cleanBuildOutputs(deps: BuildCleanupDeps): Promise<string[]>;   // the directories deleted
```

`cleanBuildOutputs` is asynchronous, so a delete of 10 to 22 GiB and hundreds of thousands of files never blocks the daemon's single event loop (the webhook server, the agent socket, every session's notification consumer and every timer). It first computes `resolvedParent = await fs.promises.realpath(agentRunsDir)`; when that rejects it logs an error and deletes nothing. For each name in `BUILD_OUTPUT_DIRS`, one after the other, it builds `dir = path.join(worktreePath, name)`; `await fs.promises.lstat(dir)` rejecting with `ENOENT` skips it without a log line (any other `lstat` error is logged and skips it); `isStrictChild(target, resolvedParent)` (synchronous, one `realpathSync`, unchanged) with `target` set to `dir` returning `false` logs `log.error('build cleanup refused: path escapes the agent-runs directory', { dir })` and leaves it; a throw from `isStrictChild` or a rejection of `await fs.promises.rm(dir, { recursive: true, force: true })` is logged with the path and the other directory is still processed. Processing the two directories one after the other keeps one removal running at a time per clone. `createSessionManager` gains the optional dependency `agentRunsDir?: string` (like `worktreeManager?`, so the 98 existing test call sites compile; the daemon always passes it) a second optional dependency `buildCleanup?: (deps: BuildCleanupDeps) => Promise<string[]>` (default `cleanBuildOutputs`; the test seam for a removal that has not resolved yet), and a private `cleanSessionBuildOutputs(sessionId, opts?: { ending?: boolean }): void`. The caller says whether the session is ending, because the callers already know it: every end path passes `{ ending: true }`, so the cleanup does not depend on what `meta.json` says. That matters on a full disk: each end path writes its terminal meta inside a try/catch that swallows the error (`src/session-mgr.ts:906-914`, `:1112-1120`, `:1562-1570`, `:1810-1818` and `abandonOnRestart` `:732-739`), and with `ENOSPC` the atomic write (`atomicWriteFileSync`, `src/session-files.ts:121`) fails, the meta stays `active`, and a re-read guard would skip the cleanup in the one case this wave exists for. The function returns when `agentRunsDir` is undefined; reads the meta inside a try/catch only to get `worktree_path` (a throw, for example a session directory pruned by `prune-sessions`, is logged and deletes nothing); returns when `opts?.ending` is not `true` and `status` is `active` (the guard stays for any caller that does not pass the flag; no end path of this spec is such a caller, and the only end that leaves a session `active` on purpose, `detachResumableSession` at `:775`, never calls it); returns when `worktree_path` is missing; returns, logging at debug level, when a removal for the same `worktree_path` is already in flight (a `Map<string, Promise<void>>` named `buildCleanups` keyed by clone path, so at most one removal runs at a time per clone); and otherwise starts `buildCleanup(...)` with a `.catch` that logs the error and a `.finally` that deletes the map entry, and returns at once without awaiting it. The end path never waits for the removal: the function returns `void`, so placing it in the `.finally` of a kill promise does not delay that promise and an escaping rejection is impossible. It is called as the last step of each end path, after the agent process is dead (and whether or not the terminal meta write succeeded): in the `.finally` of the `acp.kill()` call at the grace expiry (`:1516`, which also covers a `blocked` session whose agent is still alive at the expiry because wave 2 ends it through the same grace-period kill), the inactivity timeout (`:933`) and the session-lifetime timeout (`:1134`); after `await handle.acp.kill()` and the terminal meta write in `terminateSession` (`:1546`); in the `.finally` of the three shutdown kills: the idle kill (`:1821`), the kill of a busy session that became terminal during the drain (`:1892`) and the busy kill (`:1923`). In `monitorSubprocessExit` (the `acp.sessionEnded` handler, `:1014`) the process has already exited and the call goes in two places: in the already-terminal branch (`meta.status !== 'active'`, `:1027-1033`) before its `return` at `:1032`, which is the common path of a session that was completed or blocked and whose agent then exits by itself inside the grace period (the handler's own `clearSessionTimers` at `:1018` has cancelled the grace timer, so the grace-expiry call never runs), and after `markTerminalAndNotifyReaper` (`:1079`). In `resumeSessions()` the catch block (`:1738-1741`) first kills the client that the failed resume spawned (the client variable is declared before the `try` so the catch can reach it; `await` its `kill()` and log a rejection), because `acpSpawner` has already started an agent whose `initialize` or `loadSession` failed; `abandonOnRestart` (`:724`) then ends the session and calls `cleanSessionBuildOutputs` last, so an `abandonOnRestart` with no client (no `kiro_session_id`) cleans at once. `src/index.ts` passes `agentRunsDir: config.reaper.agentRunsDir`. With `useWorkerUid` on, the agent server works under `worktreeBase` (`src/index.ts:913`, default `<rootDir>/worktrees`), which is not under `reaper.agentRunsDir`: `isStrictChild` then refuses both directories of every terminal session, each refusal is logged as a security violation, and nothing is deleted. This is the decided outcome of Q11 (noisy but safe; cleaning `worktreeBase` is deferred, shortcut: one allowed root, upgrade by passing the base the daemon actually clones into). Wave 1's turn-end close needs no call of its own: its timer ends a session through `completeSession`, which ends at the grace-period expiry (covered above), and for a verified `closed_without_merge` result it runs the teardown that wave 1 extracts from the inactivity timeout (`src/session-mgr.ts:917-936`; `:913-914` is the end of the meta-write `try` before it), so the cleanup call that task 5.1 places after that teardown's `acp.kill()` stays in the extracted function and covers both callers. `shutdown()` does not await an in-flight removal: it may be a delete of many gigabytes, and the drain budget is bounded. A removal still running when the process exits is abandoned, which is safe: `fs.promises.rm` with `recursive` and `force` leaves at worst a partly deleted `target/` or `node_modules/` (build output, rebuilt on demand, never agent work), and a repeat of the same removal finishes the job because it is idempotent.

| Input | Result |
|---|---|
| Terminal session, both directories inside the agent-runs directory | Both deleted. |
| No `target/` in the clone | Skipped, no log line, `node_modules/` still deleted. |
| `target/` is a symlink to a directory outside the agent-runs directory | Left in place, security violation logged, `node_modules/` still handled. |
| Agent-runs directory is itself a symlink | Compared against its realpath; directories deleted. |
| `meta.status` is `active` and the caller did not pass `ending` (the resumable shutdown never calls it) | Nothing deleted. |
| The terminal meta write failed with `ENOSPC` (meta still `active`), the end path passes `{ ending: true }` | Cleanup still runs and frees the disk. |
| A removal for the same clone is still in flight | The second call is skipped (debug log). |
| The end path returns | The removal has not necessarily resolved; the end path never awaits it. |
| `shutdown()` while a removal is in flight | Not awaited; abandoned at exit, safe because the removal is idempotent. |
| `meta.worktree_path` missing | Nothing deleted. |
| `isStrictChild` throws `EPERM` | Error logged, other directory processed. |

Tests: `test/tier1/build-cleanup.test.ts` [new]: `testCleanBuildOutputsDeletesBoth`, `testCleanBuildOutputsSkipsMissingQuietly`, `testCleanBuildOutputsRefusesSymlinkEscape`, `testCleanBuildOutputsAllowsSymlinkedAgentRunsDir`, `testCleanBuildOutputsLogsIsStrictChildThrow`, `testPropertyCleanupConfinement`. `test/tier1/session-cleanup.test.ts` [new] (real `createSessionManager`, fake ACP client, temp directories, as in `test/tier1/verified-merge-complete.test.ts`): `testCleanupAfterGraceExpiry`, `testCleanupAfterInactivityTimeout`, `testCleanupAfterMaxLifetime`, `testCleanupAfterTerminateSession`, `testCleanupAfterShutdownOfIdleSession`, `testCleanupAfterShutdownOfBusySession`, `testCleanupAfterShutdownOfBusyAlreadyTerminalSession`, `testCleanupAfterSubprocessExit`, `testCleanupAfterSubprocessExitOfCompletedSession`, `testCleanupAfterTurnEndCloseMerged` (the close timer's `completeSession` ends at grace expiry and the directories are deleted then), `testCleanupAfterTurnEndCloseClosedWithoutMerge` (the shared teardown cleans), `testCleanupOnAbandonOnRestart`, `testCleanupAfterFailedResumeKillsClientFirst`, `testNoCleanupForActiveSession`, `testCleanupLogsAndSurvivesMetaReadFailure`, `testCleanupWaitsForKill`, `testCleanupRunsWhenTerminalMetaWriteFails` (the terminal `updateMeta` throws `ENOSPC` in an end path, for example the inactivity timeout, so the meta stays `active`, and the cleanup still starts and deletes), `testEndPathReturnsBeforeRemovalResolves` (a `buildCleanup` double whose promise is held open: the end path completes and its notification fires while the removal is still pending), `testSecondCleanupOfSameCloneIsSkippedWhileInFlight`, `testCleanupRejectionIsLoggedNotThrown`, `testShutdownDoesNotAwaitRemoval` (a pending removal does not delay `shutdown()`).

### C4. ROADMAP grammar (Requirements: 3.1, 3.2, 3.3, 3.7)

`src/roadmap.ts`; `src/continuous-runner.ts`.

```typescript
export const ROADMAP_ITEM_LINE = /^- \[( |x|X)\] Complete( · PR: .*)?$/;
export function parseRoadmap(content: string, log?: Logger): RoadmapTask[];   // return type unchanged
```

`parseRoadmap` splits the content on `/\r?\n/`, so a ROADMAP with CRLF line endings keeps matching `ROADMAP_ITEM_LINE`, whose `$` would otherwise fail on the trailing `\r`. A line becomes a task only when it matches `ROADMAP_ITEM_LINE` (`checked` is true for `x` or `X`). Every other line of the form `^\s*(?:[-*+]|\d+[.)])\s+\[ \]` (an unchecked checkbox in any bullet style: `-`, `*`, `+`, `1.` or `1)`, indented ones included) is collected, and when `log` is given and the list is not empty, `parseRoadmap` logs one `log.warn('ROADMAP has unchecked checkbox lines that are not items', { lines: [{ line, text }] })` per call. The runner passes its `log` at its parse sites (`src/continuous-runner.ts:244, 368`), and so does the one-shot cron path that wave 2 adds (its ROADMAP fetch also calls `parseRoadmap`, in the module that wave 2 creates for item selection on that path), so the grammar warning appears on every path that reads the ROADMAP. The task `text` is the part after the checkbox marker. The existing `findNextTask` and `markTaskChecked` are unchanged; `markTaskChecked` still replaces `[ ]` on the task line. With the grammar, a ROADMAP whose checkboxes do not match yields no tasks, so the wave 2 selection finds no open item and the run stops with `queue_empty`. A held item is not an open item, so a start whose only unchecked items are held stops with `queue_empty` too (Requirement 3.3, Q10). That is a change to wave 2's code, which this wave owns: wave 2's `startRun` (pull request 14 of wave 2, `src/continuous-runner.ts`) stops a `null` pick with `all_held` when an unchecked task has an `item`, and task 7.1 changes that one branch of `startRun` to stop with `queue_empty`, so the held-only start no longer stops with `all_held`. `all_held` stays in `ContinuousRunStopReason` and stays the stop of a continuation (`_continueRun`) whose only unchecked items are held (Requirement 3.7, wave 2's behaviour unchanged); the one-shot cron path and its `all_held` kind (in src/one-shot-item.ts, which wave 2 creates) are not changed; task 7.1 does edit that module's `parseRoadmap` call (to pass its logger) and its test file test/tier1/one-shot-item.test.ts (ROADMAP strings). Existing tests that use free-text task lines (`test/tier1/roadmap.test.ts` and the ROADMAP strings in the runner tests) change to the `Complete` form.

| Input | Result |
|---|---|
| `- [ ] Complete` | Unchecked task. |
| `- [x] Complete · PR: #12` | Checked task. |
| `- [X] Complete` | Checked task. |
| `- [ ] Fix typo in README` | Not a task; named in the one warning. |
| `* [ ] Complete` | Not a task (only `-` bullets); named in the warning. |
| `- [x] Fix typo` | Not a task, not warned (it is checked). |

Tests: `test/tier1/roadmap.test.ts`: `testParseRoadmapAcceptsOnlyCompleteLines`, `testParseRoadmapKeepsPrSuffix`, `testParseRoadmapLogsOneWarningForOtherCheckboxes`, `testParseRoadmapLogsNothingWhenAllMatch`, `testParseRoadmapKeepsReturnType`, `testParseRoadmapAcceptsCrlfLines`, `testParseRoadmapWarnsAboutIndentedCheckboxes`, `testParseRoadmapWarnsAboutPlusAndNumberedCheckboxes` (`+ [ ] x`, `1. [ ] x` and `2) [ ] x` are listed in the warning and are not tasks), `testPropertyRoadmapGrammar`. `test/tier1/continuous-runner.test.ts`: `testStartRunQueueEmptyWhenNoLineMatchesGrammar`, `testStartRunStopsQueueEmptyWhenOnlyHeldRemain` (not a regression guard: it replaces wave 2's `testStartRunStopsAllHeld`, which asserted `all_held` and fails after the change; a start whose only unchecked items are held stops with `queue_empty`), `testContinuationStopsAllHeldWhenOnlyHeldRemain` (a continuation with only held items still stops with `all_held`; wave 2's `testRunnerStopsAllHeld` keeps passing unchanged).
### C5. Cron pause and run state (Requirements: 3.4, 3.5, 3.6)

`src/continuous-runner.ts`, `src/cli-server.ts`, `bin/agent-router.ts`.

```typescript
// src/continuous-runner.ts
export function stopRunForPausedCron(
  runner: Pick<ContinuousRunner, 'getRunState' | 'requestStop'> | undefined, repo: string,
): boolean;
```

`stopRunForPausedCron` returns `false` when `runner` is undefined or `getRunState(repo)?.status` is not `running`; otherwise it calls `requestStop(repo)` and returns `true`; it never throws for a missing or stopped run. The `cron_pause` handler (`src/cli-server.ts:317`) calls it with `cronEntries[idx].repo` after it pauses the schedule. The `cron_list` handler (`:302`) adds to each entry `run: { status, phase?, stop_reason? } | null` taken from `continuousRunner?.listRuns()` for the entry's repo. `cmdCron` in `bin/agent-router.ts` prints a `RUN` column with `runStateLabel(e.run)` after `STATE`.

| Input | Result |
|---|---|
| Pause a cron whose repo has a running run | `requestStop` called once. |
| Pause a cron whose repo has no run | No error, no call. |
| Pause a cron whose run is already stopped | No error, no call. |
| `cron list`, repo held for disk | `RUN` shows `disk_low`. |
| `cron list`, repo has no run | `RUN` shows `-`. |

Tests: `test/tier1/cron-pause-run.test.ts` [new]: `testStopRunForPausedCronStopsRunningRun`, `testStopRunForPausedCronIgnoresMissingRun`, `testStopRunForPausedCronIgnoresStoppedRun`, `testCronPauseOpStopsContinuousRun`, `testCronListIncludesRunState` (the last two call the handlers over a real Unix socket, set up like `test/tier1/cli-start-continuous.test.ts`).

### C6. Parking (Requirements: 4.1-4.5, 4.14, 5.2)

`src/parking.ts` [new]; `src/session-files.ts`; `src/session-mgr.ts`.

```typescript
// src/parking.ts
export const PARKED_MINUTES_DEFAULT = 60;
export const PARKED_UNTIL_PADDING_S = 60;
export const PARKED_RESET_PROMPT_TEXT = 'The usage limit has reset. Continue the item.';
export function quotaPayloadOf(notification: ACPNotification): unknown | null;
export function parkedUntilFrom(payload: unknown, nowSec: number, log: Logger): number | null;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export function wakeDelayMs(parkedUntilSec: number, nowSec: number): number;

// src/session-files.ts: SessionMeta gains
parked_until?: number | null;       // Unix seconds; set while parked, null or absent otherwise
// termination_reason gains 'usage_limit'
```

`quotaPayloadOf` returns `notification.params` when `notification.method` is `quota/status_update`, or when `params` is an object whose `type` is `quota/status_update`; otherwise `null`. `parkedUntilFrom` returns `null` when no pool has `state` `exhausted` with a meter whose `status` is `exceeded`; otherwise the latest `Date.parse(resetsAt) / 1000` (floored) over those meters, ignoring (with `log.warn('quota resetsAt does not parse', { resetsAt })`) each `resetsAt` that is not a string or does not parse, and `nowSec + PARKED_MINUTES_DEFAULT * 60` when none is usable. `wakeDelayMs` is `min(MAX_TIMER_DELAY_MS, max(0, (parkedUntilSec + PARKED_UNTIL_PADDING_S - nowSec) * 1000))`; `setTimeout` fires at once for a delay above `MAX_TIMER_DELAY_MS` (about 24.8 days), which would inject the reset prompt long before the reset.

In `createSessionManager`, the per-session state gains `parkedUntil?: number`, `wakeTimer?` and `parkGeneration?: number` (absent counts as 0; every successful park increments it). `startNotificationConsumer` first calls `quotaPayloadOf(notification)`; when it is not `null`, the session is not parked and `state.replaying` is not set (a restart replay, C7), it calls `parkedUntilFrom(payload, now, log)` and, for a number, the private `parkSession(sessionId, acp, untilSec)`, which (1) reads the session's meta and returns without parking unless its `status` is `active` (in the grace period after `completeSession` the meta is already terminal and `updateMeta` throws, `src/session-files.ts:239-247`); (2) writes `parked_until` with `updateMeta` inside a try/catch before it touches any state: a failed write (for example `ENOSPC` on the full disk this wave is about) is logged, parks nothing and returns, because a throw would leave the `for await` loop of `startNotificationConsumer` (`src/session-mgr.ts:950-1004`) and stop the consumer for good; and (3) only then sets `state.parkedUntil`, increments `state.parkGeneration`, clears the inactivity, session-lifetime and wave 1 turn-end timers, and arms the wake timer (C7). Only after that does the consumer call `resetInactivityTimer`. The `parkedUntil` guards below ship first and are inert while nothing sets `parkedUntil` (pull request 9; they need no seam and their parked-state tests wait for pull request 10, where `parkSession` makes a parked state reachable through the public manager API, because `getOrCreateState` and `sessionStates` are private to the `createSessionManager` closure; pull request 9 keeps only the regression guard that an unparked session arms its timers as before); `parkSession`, the consumer's call to it and `wakeSession` ship together (pull request 10), so no merged state parks a session that has no wake callback. The clearing of `wakeTimer` is added in pull request 9 to `clearSessionTimers`, to the clearing loop at the start of `shutdown()` and to the timer clearing of `completeSession` (`src/session-mgr.ts:1487-1491`, which clears only `inactivityTimer`), so a session completed while parked has no live wake timer in its grace window. `resetInactivityTimer`, `enforceMaxLifetime` and the wave 1 turn-end arming function `resetTurnEndCloseTimer` (and its `cancelTurnEndCloseTimer`, which `parkSession` calls to cancel a running turn-end timer) begin with `if (state.parkedUntil !== undefined) return;`, so no notification re-arms a timer while parked. The status stays `active`, `removeSessionWorktree` is not called, and a further exhausted quota event while parked changes nothing.

| Input | Result |
|---|---|
| Pool `exhausted`, meter `exceeded`, `resetsAt` `2026-12-22T09:00:00Z` | `parked_until` is that time in Unix seconds. |
| Two exceeded meters with different `resetsAt` | The later one. |
| Exceeded meter with no `resetsAt` | Receipt time plus 3600. |
| `resetsAt` `"soon"` | Ignored with a warning; default applies when it was the only one. |
| Pool `exhausted`, no meter `exceeded` | Not parked. |
| Pool `ok`, meter `exceeded` | Not parked. |
| Notification while parked | Stream entry written, no timer armed. |
| Quota event during the grace period after `completeSession` (meta terminal) | Not parked; the consumer continues. |
| `updateMeta` throws while writing `parked_until` (`ENOSPC`) | Error logged, no parked state, no wake timer, the consumer continues with the next notification. |

Tests: `test/tier1/parking.test.ts` [new]: `testQuotaPayloadOfMatchesMethodAndParamsType`, `testParkedUntilFromLatestResetsAt`, `testParkedUntilFromDefaultsWithoutResetsAt`, `testParkedUntilFromIgnoresUnparseableResetsAt`, `testParkedUntilFromIgnoresNonExhaustedPool`, `testWakeDelayMsClampsAtZero`, `testWakeDelayMsClampsToTimerLimit`, `testPropertyParkTime`. `test/tier1/session-parking.test.ts` [new] (real manager, fake ACP client, fake timers). Pull request 9: `testUnparkedSessionArmsTimersAsBefore` (regression guard). Pull request 10, where a parked state is reachable through a quota notification to the public manager API: `testQuotaEventParksSession`, `testNotificationWhileParkedDoesNotArmInactivityTimer` (this also proves the guards of `resetInactivityTimer`, `enforceMaxLifetime` and `resetTurnEndCloseTimer`: the parked session arms none of the three), `testParkedSessionStaysActiveAndKeepsWorktree`, `testSecondQuotaEventWhileParkedIsIgnored`, `testQuotaEventOnTerminalSessionIsNotParked`, `testParkWriteFailureParksNothingAndConsumerContinues`, `testTerminateWhileParkedClearsWakeTimer` (through `clearSessionTimers`: the wake timer never fires), `testCompleteWhileParkedClearsWakeTimer`, `testShutdownClearsWakeTimer`.

### C7. Wake, restart and failure (Requirements: 4.6-4.9, 4.13, 4.15-4.18)

`src/session-mgr.ts`.

`parkSession` arms `state.wakeTimer = setTimeout(() => void wakeSession(sessionId, acp), wakeDelayMs(untilSec, nowSec))`. `wakeSession` decides whether it can act before it writes anything, in this order: (1) it returns after clearing `state.wakeTimer` (and logging) when `!registry.has(sessionId)`, when the per-session state is gone, or when the meta read throws or shows a status other than `active` (a parked session that `handleVerifiedMerged` completed, for example after an operator merged the PR, is `completed` in its 60-second grace window with a live wake timer otherwise; `updateMeta` throws for a non-active session, `src/session-files.ts:239-247`, and the wake would inject a prompt into a completed session; Requirement 4.15); (2) it re-arms the timer with a fresh `wakeDelayMs` and returns when `now` is still before `parked_until` plus `PARKED_UNTIL_PADDING_S` (a delay that was clamped to `MAX_TIMER_DELAY_MS` fires early); (3) it captures `const generation = state.parkGeneration ?? 0`, clears `state.parkedUntil` and `state.wakeTimer` and restarts `resetInactivityTimer` and `enforceMaxLifetime` (a session-lifetime timer of the full `maxLifetimeMinutes`), so a session that fails in the next steps is in its normal unparked state; (4) it writes `parked_until: null` inside a try/catch; (5) only when that write succeeded, it calls `manager.injectPrompt(sessionId, PARKED_RESET_PROMPT_TEXT, 'router')` once. A throw from step 4 (for example `ENOSPC`, the condition this wave is about) and a rejection of step 5 are both a wake failure: it is logged with the error and handled by `endSessionUsageLimit(sessionId, acp)` (Requirements 4.9, 4.16), but only when `(state.parkGeneration ?? 0) === generation` (the per-session state is read again at that point; when it is gone the failure is only logged): `injectPrompt` resolves only after the whole turn that the reset prompt starts, because `turnQueue.enqueue` resolves when the turn ends (`src/session-mgr.ts:1323`, `:1730-1731`), so the agent can hit the limit again during that turn and the quota event parks the session again (Requirement 4.1; `parkedUntil` was cleared in step 3); a later rejection of the same prompt must then neither end that session nor notify, and only logs. The wake keeps the await of `injectPrompt` and relies on this generation check; wave 1's `onDelivering` hook marks the start of a delivery, not its end, and wave 3 does not depend on it. Wake failures are also ignored while the daemon is shutting down: `createSessionManager` gains a private `let shuttingDown = false`, which `shutdown()` (`src/session-mgr.ts:1748`) sets to `true` first, and a wake failure with `shuttingDown` set is only logged (Requirement 4.18). The reset prompt is queued behind a running turn (Q3), so a shutdown drain (`turnQueue.drain()`, `:1845`) can reject it while the session is still registered and `active`; ending it `usage_limit` then would send a notification and lose a session that `leaveResumableAtShutdown` would keep resumable, and after the restart the session resumes either as an ordinary one (the `parked_until: null` write had succeeded, so it gets the router resume prompt) or re-armed from its `parked_until` (the write had thrown). The wake-timer callback is `() => void wakeSession(sessionId, acp).catch(err => log.error(...))`, so nothing escapes as an unhandled rejection. Until `endSessionUsageLimit` exists (pull request 11, sub-task 11.1), a wake failure is only logged and the session ends through its restarted inactivity timer, which is not silent. `endSessionUsageLimit` returns at once when `!registry.has(sessionId)` or the meta status is not `active` (the session was ended while the prompt was in flight, by `terminateSession`, the inactivity timeout or the lifetime timeout, which have already run the teardown, so no second `onSessionEnd` notification and no second kill), and otherwise runs the teardown of the inactivity timeout (`:917-936`): append `session_ended` with reason `usage_limit`, `updateMeta` `{ status: 'failed', completed_at, termination_reason: 'usage_limit', parked_until: null }` inside a try/catch that logs a throw (on a full disk the write may fail again) and carries on with the rest, `fireOnSessionEnded(..., 'usage_limit')`, `registry.remove`, `clearSessionTimers`, `clearPendingWakesForSession`, `removeSessionWorktree`, `sessionStates.delete`, `markTerminalAndNotifyReaper`, `onSessionEnd`, then `acp.kill()` followed by `cleanSessionBuildOutputs(sessionId, { ending: true })`. `clearSessionTimers`, the clearing loop at the start of `shutdown()` and the timer clearing of `completeSession` also clear `wakeTimer` (pull request 9). `parked_until` is cleared only on the wake and on this `usage_limit` end; the other end paths (`terminateSession`, the agent exiting by itself while parked, the shutdown abandon, `completeSession` through the verifier) leave a stale `parked_until` in a terminal session's `meta.json`, which is harmless because every reader checks the status first: `resumeSessions()` reads only `active` sessions, and `sessionStatusLabel` (C8) shows `parked` only for an `active` session. The runner needs no change: `usage_limit` is not in `RETRYABLE_TERMINATIONS`, so `notifySessionEnded` stops the run with `item_failed` (Q7). In `resumeSessions()`, for a session whose meta has `parked_until` (not `null`) it sets `state.parkedUntil`, skips `resetInactivityTimer` and `enforceMaxLifetime`, arms the wake timer with `wakeDelayMs(parked_until, now)`, and skips the router resume prompt even when `shutdown_at` was set. A quota event the agent replays while `session/load` is running parks nothing (Requirement 4.17), so an earlier exhausted `quota/status_update` from before a restart cannot park the session again and, with a past `resetsAt`, cannot inject the reset prompt at once. The mechanism is exact: today `resumeSessions()` calls `startNotificationConsumer(sessionId, acp)` at `src/session-mgr.ts:1721`, after `await acp.loadSession(...)` at `:1689`, so the consumer would read the replayed notifications only after the load has finished and no flag set during the load could catch them. The call therefore moves to directly after `await acp.initialize()` and before `await acp.loadSession(...)`. Just before it, `resumeSessions()` creates the per-session state with `replaying: true` (and with `parkedUntil` already set when the meta has a non-null `parked_until`, so the guarded timer functions arm nothing for a replayed notification), and a `finally` around the load clears `replaying` when the load resolves or rejects. While `replaying` is set, the consumer logs a Quota payload at info level (`log.info('quota event during session load skipped', { sessionId })`) and calls neither `parkedUntilFrom` nor `parkSession`; every other notification keeps its current handling (the inactivity-timer reset, the stream entry, the `complete_session` flag and the outbound-comment tracking, which all run unchanged on a replayed notification today, only earlier). An inactivity timer armed by a replayed notification before the session is registered returns at once when it fires (`!registry.has(sessionId)`), and on success `resetInactivityTimer` at `:1723` replaces it (a parked session arms none, by the guard). In the catch block of a failed resume, `clearSessionTimers(sessionId)` and `sessionStates.delete(sessionId)` run after the awaited `kill()` of the failed client (pull request 6) and before `abandonOnRestart` (before the kill, a notification still in flight from the early consumer could call `getOrCreateState` or `resetInactivityTimer` and re-create the state), so nothing armed during the replay outlives the abandoned session; the kill ends the consumer. Assumption A12 (below) says why the flag need not outlive the load.

| Input | Result |
|---|---|
| `parked_until` plus 60 s reached | Reset prompt injected once, `parked_until` null, both timers restarted. |
| Wake timer fires, session completed during its grace window (meta terminal) or no longer registered | Wake timer cleared and logged; nothing written, no timer re-armed, no prompt injected. |
| Wake time reached, `parked_until: null` write throws (`ENOSPC`) | Logged; session ends `failed`, `usage_limit`, torn down, build outputs cleaned; no prompt injected. |
| `injectPrompt` rejects | Session ends `failed`, `usage_limit`, torn down, build outputs cleaned. |
| `injectPrompt` rejects after the session was parked again during the turn the reset prompt started (the generation changed) | Logged only; the new park and its wake timer stand; no `usage_limit` end, no notification, no kill. |
| `injectPrompt` rejects, or the null write throws, while `shuttingDown` is set (the drain rejected the queued reset prompt) | Logged only; no `usage_limit` end, no notification; the shutdown leaves the session resumable. |
| `injectPrompt` rejects because the session was terminated meanwhile | Nothing happens: no second teardown, notification or kill. |
| `parked_until` more than 24.8 days away | Timer fires at the clamp, re-arms, injects only at the wake time. |
| Daemon restart, `parked_until` one hour ahead | No inactivity or lifetime timer, wake timer for one hour plus 60 s, no resume prompt. |
| Daemon restart, `parked_until` in the past | Wake timer delay 0; reset prompt injected at once. |
| `terminateSession` while parked | Wake timer cleared. |
| Exhausted Quota event replayed by the agent during `session/load` (consumer started before the load, `replaying` set) | Logged at info level, not parked, nothing written; the flag is cleared when the load resolves or rejects. |
| Non-quota notification replayed during `session/load` | Handled as today (stream entry, completion flag, outbound-comment tracking, inactivity reset). |
| `session/load` rejects | Kill the failed client (awaited), then `clearSessionTimers` and `sessionStates.delete`, then `abandonOnRestart`; no timer outlives the session. |
| Continuous run whose session ended `usage_limit` | Run stops `item_failed`. |

Tests: `test/tier1/session-parking.test.ts`. Sub-task 10.1 (wake): `testWakeInjectsResetPromptOnce`, `testWakeRestartsTimersWithFullLifetime`, `testWakeRearmsWhenFiredEarly`, `testWakeDuringGraceDoesNothing`, `testWakeRejectedPromptIsLogged`. Sub-task 11.1 (`usage_limit` end): `testWakeFailureEndsSessionUsageLimit`, `testWakeMetaWriteFailureEndsSessionUsageLimit`, `testEndSessionUsageLimitIgnoredWhenSessionAlreadyEnded`, `testEndSessionUsageLimitSurvivesMetaWriteFailure`, `testWakeFailureDuringShutdownEndsNothing`, `testWakeFailureWhileReparkedEndsNothing`. Sub-task 12.1 (restart): `testResumeParkedSessionArmsNoTimersAndWakesAtParkedUntil`, `testResumeParkedSessionPastParkedUntilWakesAtOnce`, `testResumeParkedSessionSkipsRouterResumePrompt`, `testReplayedQuotaEventDuringLoadParksNothing`, `testNonQuotaEventsDuringReplayKeepCurrentHandling`, `testQuotaEventAfterLoadParksAgain`, `testReplayFlagAndTimersClearedWhenLoadRejects`. `test/tier1/continuous-runner.test.ts`: `testUsageLimitEndStopsRunWithItemFailed` (regression guard).

### C8. Cron guard and ls (Requirements: 4.10, 4.11, 4.12)

`src/cron-guard.ts`, `src/ls-pagination.ts`, `bin/agent-router.ts`.

```typescript
// src/ls-pagination.ts
export function sessionStatusLabel(meta: { status: string; parked_until?: number | null }): string;   // 'parked' only when status is 'active' and parked_until is a number
```

`canCronRefire` (`src/cron-guard.ts:33-41`) gets `|| last.termination_reason === 'usage_limit'` in its `failed` case; `isRepeatedFailure` requires the newest three terminal sessions to be `failed` and none of them `usage_limit` (`newest.every((s) => s.status === 'failed' && s.termination_reason !== 'usage_limit')`): a `usage_limit` end counts as not failed, so it breaks the streak when it is within the newest three, and is not skipped over to look at older sessions (decision Q9). `sessionStatusLabel` returns `parked` when `status` is `active` and `parked_until` is a number, else `status` (a terminal session that kept a stale `parked_until`, see C7, shows its real status); `cmdLs` uses it for the status column (`SessionMetaLike` gains `parked_until?: number | null`).

| Input | Result |
|---|---|
| Newest session `failed`, `usage_limit` | `canCronRefire` is `true`. |
| Three newest `failed`, one of them `usage_limit` | `isRepeatedFailure` is `false`. |
| Four newest `failed`, `usage_limit` second newest | `isRepeatedFailure` is `false`: the streak is broken, the older `failed` sessions are not looked at past it. |
| Four newest `failed`, `usage_limit` fourth newest | `isRepeatedFailure` is `true`: it lies outside the window of three. |
| `status` `active`, `parked_until` set | Status column `parked`. |
| `status` `abandoned` or `failed`, stale `parked_until` set | The real status. |
| `parked_until` `null` | The real status. |

Tests: `test/tier1/cron-refire-guard.test.ts`: `testCanCronRefireUsageLimitIsClean`, `testIsRepeatedFailureIgnoresUsageLimit`, `testIsRepeatedFailureUsageLimitBreaksStreakInFourSessions`. `test/tier1/ls-pagination.test.ts`: `testSessionStatusLabelParked`, `testSessionStatusLabelDefaultsToStatus`, `testSessionStatusLabelTerminalWithParkedUntil`.

## Data Models

- **`meta.json`**: `parked_until?: number | null` (Unix seconds); `termination_reason` gains `'usage_limit'`. Example: `{ "session_id": "01K…", "status": "active", "parked_until": 1717200060 }`.
- **Config**: top-level `minFreeDiskGb: number` (default 20, `0` disables, gibibytes).
- **`ContinuousRunState`**: `disk_low_seen: boolean`. **`ContinuousRunPhase`**: `'disk_low'`. **`ContinuousRunDTO`**: `phase?: 'disk_low'`.
- **`RunHeldPayload`**: see C2.

Backward compatibility: sessions without `parked_until` run as before; a config without `minFreeDiskGb` gets the default of 20, which is the one behaviour change for an operator with less than 20 GiB free (set `0` to opt out).

## Correctness Properties

### Property 1: Disk threshold

*For any* `bavail`, `bsize` and `minFreeDiskGb` above 0, `checkDiskSpace` returns `{ ok: true }` exactly when `bavail * bsize >= minFreeDiskGb * BYTES_PER_GIB`, and an `ok: false` result carries a non-negative `availableGb` below `thresholdGb`.
**Validates: Requirements 1.1, 1.7**

### Property 2: Cleanup confinement

*For any* layout of a clone under a temporary agent-runs directory in which `target` and `node_modules` are each absent, a real directory or a symlink to a directory outside it, `cleanBuildOutputs` deletes exactly the real directories, and no path outside the agent-runs directory is ever removed.
**Validates: Requirements 2.3, 2.4, 2.5**

### Property 3: Grammar

*For any* list of lines, `parseRoadmap` returns a task for a line exactly when it matches `ROADMAP_ITEM_LINE`, and `checked` equals whether the marker is `x` or `X`.
**Validates: Requirements 3.1**

### Property 4: Park time

*For any* quota payload and `nowSec`, `parkedUntilFrom` is `null` unless some pool is `exhausted` with an `exceeded` meter, and otherwise equals the maximum of the parsed `resetsAt` seconds of those meters, or `nowSec + 3600` when none parses.
**Validates: Requirements 4.1, 4.2, 4.3, 4.4**

Test names for each property are in the component that states it.

### Requirements not covered by a property

- 1.2-1.6, 1.8-1.13: runner holds, notification, stop and shutdown, the statfs failure, the config rule, the `ls` display and the resume log; example tests in C1 and C2.
- 2.1, 2.2, 2.6-2.11: end paths and error handling; example tests in C3.
- 3.3-3.7: queue stop, cron pause, run state and the continuation stop; example tests in C4 and C5.
- 4.5-4.18: timer suspension, wake, restart, failure, guard, `ls`, the clamped wake timer, the parking and wake error paths and the replay guard; example tests in C6, C7 and C8.

## Error Handling

| Component | Error condition | Behavior | Criterion |
|---|---|---|---|
| C1 | `fs.statfsSync` throws (after the `ENOENT` retry through the ancestors) | The check counts as failed: the runner holds, the one-shot fire is skipped, both with the error logged | 1.10 |
| C1 | `minFreeDiskGb` negative or not a number | `FatalError: Invalid "minFreeDiskGb": must be a number at or above 0`; a hot reload keeps the previous config | 1.9 |
| C2 | Disk low or unreadable at the gate | No session; phase `disk_low`; warning and one notification; re-check after 600 s | 1.2, 1.3 |
| C3 | `fs.promises.realpath(agentRunsDir)` rejects | Error logged, nothing deleted | 2.3 |
| C3 | `target/` or `node_modules/` missing | Skipped, no log | 2.4 |
| C3 | `isStrictChild` returns `false` for an existing directory | Security violation logged, directory left, the other one processed | 2.5 |
| C3 | `isStrictChild` throws or `fs.promises.rm` rejects | Error logged with the path, the other directory processed | 2.6 |
| C4 | Unchecked checkbox line outside the grammar | One warning listing them; not a task | 3.2 |
| C5 | Cron paused, run missing or stopped | No error, no call | 3.5 |
| C6 | `resetsAt` missing or unparseable | Warning for an unparseable one; default of 60 minutes when none is usable | 4.3 |
| C6 | Session meta not `active`, or the `parked_until` write throws | Logged, nothing parked, no state set; the notification consumer continues | 4.14 |
| C7 | Reset prompt rejects | Session ends `failed`, `usage_limit`, torn down; nothing when the session was already ended | 4.9 |
| C7 | Wake timer fires for an unregistered or non-`active` session | Wake timer cleared, logged; no write, no timer, no prompt | 4.15 |
| C7 | `parked_until: null` write throws at the wake | Logged; session ends `failed`, `usage_limit`, torn down | 4.16 |
| C3 | Meta read throws in `cleanSessionBuildOutputs` | Logged, nothing deleted, no throw out of the kill's `.finally` | 2.7 |

## Testing Strategy

All tests are Tier 1 (`test/tier1/`), run by `npm run test` with no network, no real tokens and no real agent. The runner tests use the stubs and `vi.useFakeTimers()` of `test/tier1/continuous-runner.test.ts`, with `statfs` injected; session-manager tests use the real `createSessionManager` with a fake ACP client and temporary directories, as `test/tier1/verified-merge-complete.test.ts` does; property tests use `fast-check` with at least 100 runs. Commands: `npm run typecheck`, `npm run test`.

The `getConfig` fixtures of the existing runner tests and the config written by `test/harness/test-daemon.ts` set `minFreeDiskGb: 0`, so no existing test depends on the host's free disk space.

## Requirements Traceability

| Requirement | Components | Properties |
|---|---|---|
| 1 | C1, C2 | 1 |
| 2 | C3 | 2 |
| 3 | C4, C5 | 3 |
| 4 | C6, C7, C8 | 4 |
| 5 | C1, C2, C6 | none |
