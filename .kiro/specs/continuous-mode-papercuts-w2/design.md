# Design Document: Continuous mode papercuts W2

## Overview

This design ends a session that cannot finish its item as `blocked`, keeps the check watchdog working when GitHub forbids check-runs, nudges a session whose PR never got CI, makes the daemon pick the ROADMAP item itself, and holds blocked items out of the queue until an operator releases them. It extends existing modules and the existing `meta.json` files; it adds no database table and no config key. Holds are derived from session files on disk each time they are needed, so a daemon restart loses nothing.

The work ships as seventeen pull requests in this order, each building on the previous ones: (1) blocked status, meta, guards and the report parser (C1), (2) the block operation and the terminal-status surfaces (C2, C1), (3) session outcome sink (C3), (4) blocked surfaces (C4), (5) GitHub probes and the pure CI resolver (C5, C6), (6) watchdog poll, `getCiHealth` and `/health` (C6, C7), (7) CI-start nudge (C8), (8) ROADMAP item parser (C9), (9) item meta, prompt and the sink's `item_mismatch` rejection (C10, C3), (10) runner item selection (C11), (11) one-shot item selection (C12), (12) hold derivation and release writer (C13), (13) `unhold` operation and command (C15), (14) hold-aware runner picking (C14), (15) blocked-end handling in the runner (C14), (16) one-shot holds (C12), (17) blocked-hold prune warnings (C1), which follows pull request 1 and may land any time after it.

### Key Design Decisions

- **`blocked` is a session status, not a new table.** `SessionMeta['status']` (`src/session-files.ts:17`) and the two runtime sets `VALID_STATUSES` and `TERMINAL_STATUSES` (`src/session-files.ts:90-91`) gain `'blocked'`, and `termination_reason` (`src/session-files.ts:20-32`) gains `'blocked'`. The SQLite types in `src/task-types.ts` already have `blocked` states and are not touched. Rejected: a separate holds table, because holds must be derived from `meta.json` on disk.
- **`options` are choices; `needs` is the category; `reason_code` is inside `blocked`.** `blocked.options` is a list of short strings a person picks between (`BLOCKED_OPTIONS_MAX_COUNT` entries of at most `BLOCKED_OPTION_MAX_LENGTH` characters). The kind of help needed is a separate optional `blocked.needs` typed by `BlockedNeeds`, and `reason_code` is read from `blocked.reason_code`, where the brief puts it; the top-level `reason_code` argument of `report_outcome` is ignored for blocked reports.
- **A blocked report without `item` is recorded, not rejected.** The tool schema marks `blocked.item` required, but a report that arrives without it still ends the session `blocked` and becomes a run-wide hold. Rejecting it would leave the agent with no way to report.
- **`blockSession` is a `SessionManager` method.** Writing terminal meta, firing `onSessionEnd` and killing the agent already live in `src/session-mgr.ts`; a standalone writer would duplicate them. The grace-period kill of `completeSession` (`src/session-mgr.ts:1500-1522`) moves into a private function both methods call, so the agent that called `report_outcome` still gets its tool response before the process is killed.
- **The watchdog fallback is pure over pre-fetched results.** The poll loop fetches check-runs, actions runs and the combined status, then `resolveCiSignal` merges them. Probe methods return the HTTP status instead of throwing, because the decision depends on the status. They sit on a new `CiProbeClient` interface, not on `GitHubClient`, so the nine existing `GitHubClient` test doubles keep compiling.
- **"Statuses only" is derived, not configured.** A repo whose CI reports only commit statuses has a non-empty combined status, so it is never nudged. No config flag exists.
- **Nudge state is per head SHA and in memory.** `ciStartEmptySince` and `ciStartNudged` live in the watchdog closure, like `nudgedChecks`. A daemon restart restarts the 15-minute count and may nudge a SHA a second time; this is accepted.
- **The daemon picks the item from parsed headings.** `RoadmapTask` gains `item?: string`, set from the nearest `### <id>.` heading; the return type of `parseRoadmap` does not change, so existing callers compile unchanged.
- **Release means setting `released_at`.** A dedicated writer `writeBlockedReleasedAt` bypasses the active-only guard of `updateMeta` (`src/session-files.ts:239-248`), the way `writeWorktreeReapedAt` does.
- **`unhold` does not restart a run.** A run stopped by `all_held`, `run_held` or `repeat_blocked` stays stopped until something starts it again: `agent-router start-continuous`, or the next cron fire (a `blocked` newest session is clean for the cron guard, criterion 1.7, so the fire calls `startRun`, which re-reads the holds and may stop the run at once). Because holds come from disk, a restart after `unhold` picks up the release with no extra state.
- **Blocked ends use the runner's failure cap.** They add to `consecutive_failures` and stop at the existing `REPEATED_FAILURE_LIMIT` (`src/continuous-runner.ts:46`); no new constant exists.
- **The blocked-outcome pull requests stop the run on a blocked end; pull request 15 replaces that.** Criterion 1.11 is the behaviour until pull request 15, which replaces it with criteria 5.4 to 5.8. There is no runtime toggle.

| Component | Requirements | Files |
|---|---|---|
| C1 Blocked status and meta | 1.2, 1.3, 1.6, 1.7, 1.12, 1.14, 1.16, 5.15, 5.17 | `src/session-files.ts`, `src/cron-guard.ts`, `src/sse-broker.ts`, `src/web-routes.ts`, `src/ui/logic.ts`, `src/reaper.ts`, `src/prune-sessions.ts`, `bin/agent-router.ts` |
| C2 Block operation | 1.1, 1.13, 1.15 | `src/session-mgr.ts` |
| C3 Session outcome sink | 1.1-1.5, 1.10, 1.13, 1.17 | `src/session-outcome.ts` [new], `src/index.ts`, `src/mcp-server.ts`, `prompts/agent-router.md` |
| C4 Blocked surfaces | 1.8, 1.9, 1.11 | `src/ls-pagination.ts`, `bin/agent-router.ts`, `src/notify.ts`, `src/continuous-runner.ts` |
| C5 GitHub probes | 2.1 | `src/github.ts` |
| C6 Watchdog fallback | 2.1-2.3, 2.6 | `src/check-watchdog.ts` |
| C7 Health reporting | 2.4, 2.5 | `src/health.ts`, `src/server.ts`, `src/index.ts` |
| C8 CI-start nudge | 3.1-3.4 | `src/check-watchdog.ts` |
| C9 ROADMAP items | 4.1, 4.2, 4.9 | `src/roadmap.ts` |
| C10 Item prompt and meta | 1.17, 4.3, 4.10, 5.3 | `src/prompt.ts`, `src/session-mgr.ts`, `src/session-files.ts`, `prompts/agent-router.md` |
| C11 Runner item selection | 4.3, 4.7, 4.8, 4.9 | `src/continuous-runner.ts` |
| C12 One-shot item selection | 4.4-4.6, 4.9, 5.9 | `src/one-shot-item.ts` [new], `src/index.ts` |
| C13 Hold derivation and release | 5.1, 5.2, 5.10, 5.11 | `src/holds.ts` [new], `src/session-files.ts` |
| C14 Runner holds | 5.2-5.8 | `src/continuous-runner.ts` |
| C15 `unhold` command | 5.10-5.14, 5.16 | `src/cli-server.ts`, `src/unhold-cli.ts` [new], `src/index.ts`, `bin/agent-router.ts` |

Order and independence: C1 comes first (every other blocked-related component uses its types). C2 depends on C1, C3 on C2, C4 on C1. C5 comes before C6, C6 before C7 and C8. C9 comes before C10, C10 before C11 and C12. C13 depends on C1 and C10; C15 depends on C13; C14 depends on C11 and C13; the one-shot holds depend on C12 and C13.

Data flow for the reference scenario: `start-continuous` -> C11 parses `ROADMAP.md` (C9) and picks `151a` -> C10 writes `meta.item` and the prompt line -> the agent calls `report_outcome` -> C3 sink -> C2 `blockSession` writes `status: 'blocked'` -> after the grace period `notifySessionEnded` runs (C14) -> `deriveHolds` (C13) holds `151a` -> C11 picks `151b` and C14 puts `151a` in the skip list -> `unhold --item 151a` (C15) sets `blocked.released_at`.

### Assumptions about existing code

These facts about the existing code hold at `3ca37db`.

- **A1**: `src/session-files.ts` exports `createSessionFiles`, which returns a `SessionFiles` with `updateMeta`, `readMeta`, `listSessions` and `writeWorktreeReapedAt`. There is no standalone meta writer.
- **A2**: `src/check-watchdog.ts` exports `createCheckWatchdog`, `allTerminal`, `summarizeConclusion` and `nudgeKey`; its `poll` calls `github.getCheckRunsForRef` and delivers wake prompts with `sessionMgr.injectPrompt(sessionId, prompt, 'router')`.
- **A3**: `src/notify.ts` exports `shouldNotify` and `sendSessionEndNotification`; `src/index.ts` calls both from the `onSessionEnd` callback of `createSessionManager`, filtered by `notifyOnSessionEnd.events`.
- **A4**: `src/health.ts` exports `buildHealthResponse`, `HealthState` and `HealthResponseBody`; `src/server.ts` registers `GET /health` from `HealthDeps` (`src/server.ts:17`).
- **A5**: `bin/agent-router.ts` dispatches subcommands to `cmd*` functions (for example `cmdStartContinuous`, `cmdLs`) and sends requests with `sendToDaemon`; `src/cli-server.ts` answers them from an op-handler table whose op names are listed in the `CliRequest` type.
- **A6**: `src/agent-server.ts` accepts `reportOutcomeSink` in `AgentServerDeps` and answers `report_outcome not available in this daemon` when it is unset; `src/index.ts` does not pass it today.
- **A7**: `BlockedNeeds` is exported from `src/task-types.ts`.

## Architecture

```mermaid
graph TD
    Agent[Agent report_outcome] --> Sink[C3 session outcome sink]
    Sink --> Block[C2 blockSession]
    Block --> Meta[meta.json]
    Meta --> Holds[C13 deriveHolds]
    Holds --> Runner[C14 ContinuousRunner]
    Holds --> OneShot[C12 one-shot item selection]
    Roadmap[C9 parseRoadmap] --> Runner
    Roadmap --> OneShot
    Unhold[C15 unhold] --> Meta
    Probes[C5 GitHub probes] --> Watchdog[C6 and C8 CheckWatchdog]
    Watchdog --> Health[C7 health]
```

## Components and Interfaces

### C1. Blocked status and meta (Requirements: 1.2, 1.3, 1.6, 1.7, 1.12, 1.14, 1.16, 5.17, 5.15)

Lives in `src/session-files.ts`, `src/cron-guard.ts`, `src/sse-broker.ts`, `src/web-routes.ts`, `src/ui/logic.ts`, `src/reaper.ts` and `src/prune-sessions.ts`.

```typescript
export const BLOCKED_STATUS = 'blocked';
export const BLOCKED_OPTIONS_MAX_COUNT = 10;
export const BLOCKED_OPTION_MAX_LENGTH = 200;
/** Runtime list behind the `BlockedNeeds` type; `parseBlockedReport` and the MCP enum both use it. */
export const BLOCKED_NEEDS_VALUES = ['credential', 'decision', 'access', 'other'] as const;
/** An item id: digits with an optional lowercase letter. */
export const ITEM_ID_PATTERN = /^\d+[a-z]?$/;

export interface BlockedMeta {
  item?: string;
  reason_code?: string;
  question?: string;
  /** Short choices the person picks between. */
  options?: string[];
  /** Kind of help needed. */
  needs?: BlockedNeeds;
  /** Unix seconds; set by unhold. */
  released_at?: number;
}

export function parseBlockedReport(blocked: unknown): BlockedMeta | null;
```

`SessionMeta['status']` and `SessionMeta['termination_reason']` gain `'blocked'`, `SessionMeta` gains `blocked?: BlockedMeta`, and `VALID_STATUSES` and `TERMINAL_STATUSES` gain `'blocked'`, so `updateMeta` accepts `{ status: 'blocked' }` on an active session. `canCronRefire` (`src/cron-guard.ts:33-41`) gets `case 'blocked':` beside `'completed'` and `'abandoned'`. `isTerminalStatus` in `src/sse-broker.ts` and `VALID_STATUSES` in `src/web-routes.ts:30` gain `'blocked'` so the web UI treats a blocked session as terminal and `validateStatus` accepts it. The web UI status type `SessionStatus` and `statusToBadge` in `src/ui/logic.ts:6,73` also gain `'blocked'` (badge `'yellow'`), because `statusToBadge` is an exhaustive `switch`. `src/reaper.ts` only tests `status === 'active'`, so a blocked session already counts as ended there and is a normal prune candidate for the reaper and `agent-router prune-sessions`: once its directory is deleted the hold is released with no trace, breaking owner rule (b). Both drop paths therefore report each hold they drop, and only after the deletion succeeded. The reaper reads the session's meta before it deletes anything (after `rmSync` the meta file no longer exists) and logs `log.warn('blocked_hold_pruned', { sessionId, item })` only after its `fs.rmSync` of the session directory has succeeded (`src/reaper.ts:399`), when that earlier-read meta status is `'blocked'` with no `blocked.released_at`. `agent-router prune-sessions` does it in `cmdPruneSessions` (`bin/agent-router.ts`, which has no `Logger`): after each successful `fs.rmSync` of a candidate, never on `--dry-run`, it writes the line returned by the new pure `blockedHoldPrunedWarning(sessionId, meta)` for the meta it read before the deletion of `src/prune-sessions.ts` (`null` unless the meta status is `'blocked'` with no `blocked.released_at`) to stderr; `selectSessionsToPrune` and `PruneInput` are unchanged. In both, `item` is `blocked.item`, or `null` for a run-wide hold. `BLOCKED_NEEDS_VALUES` is declared `as const satisfies readonly BlockedNeeds[]`, and a type test (`expectTypeOf<BlockedNeeds>().toEqualTypeOf<(typeof BLOCKED_NEEDS_VALUES)[number]>()`) fails the build when the union in `src/task-types.ts` and the list drift apart.

`parseBlockedReport` takes the `blocked` argument of `report_outcome`; every field, `reason_code` included, is read from that object.

| Input | Result |
|---|---|
| `null` or `undefined` (a JSON `null` counts as absent) | `{}`: no `item`, a run-wide hold once stored. |
| Object with string `item`, `question`, `reason_code`, string-array `options`, valid `needs` | The same fields. |
| Object whose `question` or `reason_code` is missing, empty or not a string | That field left out. |
| Object with no `options`, no `needs`, or neither | Report accepted; the absent fields are left out. |
| Object whose `item` is missing, `null` or an empty string | `item` left out (a run-wide hold once stored); a `null` `item` is read as absent, like `blocked: null`, because the schema marks `item` required and an agent with no item may send `null`. |
| Object whose `item` is a number | The number's decimal string (`String(152)` is `"152"`), then checked against `ITEM_ID_PATTERN` like a string. |
| Object whose `item` is a non-empty string that does not match `ITEM_ID_PATTERN` (`"item 151a"`, `"151A"`), or is neither a string, a number nor `null` | `null`: the whole report is rejected and the session stays active, so a phantom id is never stored. |
| `options` with more than `BLOCKED_OPTIONS_MAX_COUNT` non-empty entries or an entry longer than `BLOCKED_OPTION_MAX_LENGTH` | Empty entries dropped first, then the first `BLOCKED_OPTIONS_MAX_COUNT` of the rest, each cut to `BLOCKED_OPTION_MAX_LENGTH` characters. |
| `options` that is not an array of strings | `null`. |
| `needs` that is not a `BlockedNeeds` value | `null`. |
| String, number or array instead of an object | `null`. |

Tests: `test/tier1/session-files.test.ts`: `testUpdateMetaAcceptsBlockedStatus`, `testParseBlockedReportKeepsFields`, `testParseBlockedReportWithoutItem` (also covers an empty-string `item`: the report is accepted and `item` is left out, per Requirement 1.3), `testParseBlockedReportNullItemIsAbsent`, `testParseBlockedReportUndefinedIsRunWide`, `testParseBlockedReportAcceptsNumberItem`, `testParseBlockedReportRejectsBadItem`, `testParseBlockedReportAcceptsChoiceOptions`, `testParseBlockedReportCapsOptions`, `testParseBlockedReportRejectsBadOptions`, `testParseBlockedReportRejectsBadNeeds`, `testParseBlockedReportRejectsNonObject`, `testParseBlockedReportWithoutOptionsOrNeeds`, `testParseBlockedReportDropsEmptyBeforeCapping`, `testBlockedNeedsValuesCoverUnion`, `testPropertyParseBlockedReport`. `test/tier1/cron-refire-guard.test.ts`: `testCanCronRefireBlockedIsClean`. `test/tier1/web-server/session-listing.test.ts`: `testValidateStatusAcceptsBlocked`. `test/tier1/web-server/ui-logic.test.ts`: `testStatusToBadgeBlockedIsYellow`. `test/tier1/web-server/sse-blocked.test.ts` [new]: `testSubscribeClosesForBlockedSession` (a session whose `meta.json` has status `blocked` is closed after the backlog replay). `test/tier1/reaper.test.ts`: `testReaperLogsBlockedHoldPruned` (the reaper logs `blocked_hold_pruned` with the session id and item after it removed the directory of a blocked session with no `blocked.released_at`, logs nothing for a released one, and logs nothing when `rmSync` throws). `test/tier1/prune-sessions.test.ts`: `testBlockedHoldPrunedWarningForUnreleasedBlockedSession` (the warning names the session id and item, or `null` item for a run-wide hold; `null` for a released, an active and a completed session).

### C2. Block operation (Requirements: 1.1, 1.13, 1.15)

Lives in `src/session-mgr.ts`.

```typescript
// a narrow interface, NOT a member of SessionManager: adding a required member to SessionManager
// would break the many typed SessionManager test doubles (as CiProbeClient does for GitHubClient)
export interface SessionBlocker {
  blockSession(sessionId: string, blocked: BlockedMeta): Promise<void>;
}
// createSessionManager returns SessionManager & SessionBlocker
```

`blockSession` throws `Error('No active session found: <id>')` when the session is not in the registry, and `Error('Session <id> is not active')` when `sessionFiles.readMeta(sessionId).status` is not `active`; a session in its grace period after `completeSession` or an earlier `blockSession` already has a terminal status, so a second call cannot append a second `session_ended` entry, repeat the notification or start a second grace timer. `completeSession` gets the matching guard for the blocked case: when `sessionFiles.readMeta(sessionId).status` is `blocked` it throws `Error('Session <id> already ended blocked')` before it verifies PRs, appends a stream entry, calls `onSessionEnd` or starts a grace timer, so an agent that calls `complete_session` after `report_outcome blocked` cannot send a second notification or overwrite the first grace timer (the guard covers `blocked` only, because a verifier-confirmed merge writes terminal meta before it calls `completeSession`). Otherwise it marks the session intentionally completed (`completionFlag`, as `completeSession` does), clears its pending wakes, appends a `session_ended` stream entry with reason `blocked`, calls `sessionFiles.updateMeta(sessionId, { status: 'blocked', completed_at, termination_reason: 'blocked', blocked })`, calls `markTerminalAndNotifyReaper` and `onSessionEnd`, clears the inactivity timer and starts the grace-period kill. That kill is the block currently inline in `completeSession`, extracted into a private `startGraceKill(sessionId, handle)` that both methods call, and `resetInactivityTimer` (`src/session-mgr.ts:822`) does nothing while that grace timer is pending (`startNotificationConsumer` calls it on every agent notification, `src/session-mgr.ts:953`, so with `inactivityMinutes` of 1 or less the inactivity timer would otherwise fire inside the 60-second grace period, append a spurious `session_ended` `timeout_inactivity` entry and call `onSessionEnd` a second time, which sends a duplicate notification). `startGraceKill` also clears the session's max-lifetime timer: `enforceMaxLifetime` keeps running during the grace period today, and a lifetime cap that expires inside those 60 seconds would call `fireOnSessionEnded(..., 'timeout_max_lifetime')` (`src/session-mgr.ts:1124`) with a hard-coded reason and run `onSessionEnd` a second time, so the runner would treat a blocked end as a retryable timeout. When the grace timer fires it reads `termination_reason` from meta, so `onSessionEnded` receives `blocked`.

| Input | Result |
|---|---|
| Active session, valid `BlockedMeta` | Meta has `status` `blocked`, `termination_reason` `blocked` and `blocked`; `onSessionEnd` called once. |
| Session not registered | Throws `No active session found: <id>`. |
| Session whose meta status is not `active` | Throws `Session <id> is not active`; meta unchanged. |
| `completeSession` for a session whose meta status is `blocked` | Throws `Session <id> already ended blocked`; meta, stream and timers unchanged. |
| Grace period elapsed | `onSessionEnded(sessionId, repo, 'blocked')` is called and the agent process is killed. |

Tests: `test/tier1/session-block.test.ts` [new]: `testBlockSessionWritesBlockedMeta`, `testBlockSessionUnknownSessionThrows`, `testBlockSessionRejectsSecondCall`, `testBlockSessionFiresOnSessionEndOnce`, `testBlockSessionNotifiesRunnerAfterGrace`, `testBlockSessionGraceIgnoresInactivityTimer`, `testBlockSessionGraceClearsLifetimeTimer`, `testCompleteSessionAfterBlockRejected`.

### C3. Session outcome sink (Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.10, 1.13, 1.17)

Lives in `src/session-outcome.ts` [new], `src/index.ts`, `src/mcp-server.ts` and `prompts/agent-router.md`.

```typescript
export function createSessionOutcomeSink(deps: {
  sessionMgr: Pick<SessionManager, 'getActiveSession'> & SessionBlocker;
  sessionFiles: Pick<SessionFiles, 'readMeta'>;
  log: Logger;
}): NonNullable<AgentServerDeps['reportOutcomeSink']>;
```

The returned sink has the existing `reportOutcomeSink` signature and returns a boolean; `src/agent-server.ts` answers the tool call `{ ok: <boolean>, accepted: <boolean> }`, so a `false` is `{ ok: false, accepted: false }`. For `outcome` other than `blocked` the sink returns `false`. For `blocked` it calls `parseBlockedReport(payload.blocked)`; on `null`, when `getActiveSession(sessionId)` is `null`, when `readMeta(sessionId)` throws (a registered session whose `meta.json` cannot be read; it is logged once, by the `log.warn` below with reason `unreadable_meta` and the error message), or when `readMeta(sessionId).status` is not `active`, or when the parsed report's `item` is set and `readMeta(sessionId).item` is set and differs, it returns `false` (a session the daemon gave an item can only report that item: otherwise `deriveHolds` holds the reported id, leaves the picked `meta.item` unheld, and the runner picks `meta.item` again until `repeated_failure` stops the run); otherwise it starts `blockSession` without awaiting it, logs a rejection with `log.error`, and returns `true`. The top-level `reason_code` argument is ignored for blocked reports. Every `false` for a `blocked` report is logged with `log.warn`, with the session id and a reason code (`invalid_report` when `parseBlockedReport` returns `null`, `unknown_session`, `unreadable_meta`, `not_active` or `item_mismatch`), so the operator can see why a report was refused; the agent still gets the bare `{ ok: false, accepted: false }` (shortcut: the reason is logged, not returned, because `src/agent-server.ts` answers only `{ ok, accepted }`; the tool schema's `pattern` on `item` lets the agent correct a bad id before it sends; upgrade to returning the reason if agents keep sending rejected reports). `src/index.ts` changes the declaration `let sessionMgr: SessionManager;` (line 777) to `let sessionMgr: SessionManager & SessionBlocker;`, because the narrower declared type would drop the `SessionBlocker` part of the `createSessionManager` result, and passes `reportOutcomeSink: createSessionOutcomeSink({ sessionMgr, sessionFiles, log })` to `createAgentServer` (`src/index.ts:900`). The `report_outcome` tool in `src/mcp-server.ts:164` declares `blocked` with properties `item` (`type` `['string', 'null']`, so a client that validates against the schema may send the `null` that C1 reads as a run-wide hold; `pattern` from `ITEM_ID_PATTERN.source` applies to the string), `question` (string), `reason_code` (string), `options` (array of strings, `maxItems` `BLOCKED_OPTIONS_MAX_COUNT` and `maxLength` `BLOCKED_OPTION_MAX_LENGTH`, both imported constants and not literals) and `needs` (`enum` built from `BLOCKED_NEEDS_VALUES`) and `required: ['item']`. `prompts/agent-router.md` gains a subsection `### When you cannot finish the item` telling the agent to call `report_outcome` with `outcome` `blocked`, the item id in `blocked.item`, its question in `blocked.question`, a short code in `blocked.reason_code` and, when it has them, the choices it offers in `blocked.options`, and then to stop. The four stop bullets of §8 of `prompts/agent-router.md` ("Missing toolchain", "Auth failures", "CI divergence", "No root", lines 175-194) are rewritten to say the same thing: today they tell the agent to "report it in a PR comment or session message" and stop, and an agent that follows them idles until `timeout_inactivity`, so the session would never end `blocked` (Requirement 1.10); each keeps its existing prohibitions.

Ordering note: the `item_mismatch` check reads `readMeta(sessionId).item`, and `SessionMeta.item` is introduced by C10 (pull request 9), so the check and its test `testSinkRejectsItemMismatch` land in task 9.1, the first task in which `meta.item` exists; until that pull request no session has `meta.item`, so there is nothing to compare.

| Input | Result |
|---|---|
| `blocked` report for an active session | `blockSession` started; sink returns `true`. |
| `blocked` report with no `item` | Same: session ends `blocked` with no `item`. |
| `blocked` report with choices such as `["rename the API", "keep the old name"]` | Accepted; the choices are stored as `options`. |
| `blocked` report with non-string options, a bad `needs`, a bad `item` (`"151A"`) or a non-object `blocked` | Sink returns `false`; session stays active. |
| `blocked` report with a numeric `item` such as `152` | Accepted; stored as `"152"`. |
| Registered session whose `meta.json` cannot be read | Sink returns `false` and logs. |
| Blocked report whose `item` differs from the session's `meta.item` (once C10 has stored it) | Sink returns `false` and logs `item_mismatch`; the session stays active. |
| `succeeded`, `failed` or any other `outcome` string | Sink returns `false`; the tool answer is `{ ok: false, accepted: false }`. |
| Unknown session, or a session already ended or in its grace period | Sink returns `false`. |

Tests: `test/tier1/session-outcome.test.ts` [new]: `testSinkBlocksActiveSession`, `testSinkAcceptsReportWithoutItem`, `testSinkAcceptsChoiceOptions`, `testSinkReturnsFalseForOtherOutcomes` (`succeeded`, `failed` and `cancelled`, with `parseBlockedReport` not called), `testSinkAcceptsMissingBlockedArgument` (`outcome` `blocked` with no `blocked` argument ends the session as a run-wide hold), `testSinkRejectsBadOptions`, `testSinkRejectsBadItem`, `testSinkLogsRejectionReason`, `testSinkAcceptsNumericItem`, `testSinkRejectsUnreadableMeta`, `testSinkRejectsUnknownSession`, `testSinkRejectsSessionAlreadyEnding`, `testSinkRejectsItemMismatch` (a session with `meta.item` `151b` reports `blocked.item` `151a`: the sink returns `false`, logs `item_mismatch` and does not call `blockSession`; a report with no `item` is unaffected), `testPromptInstructsBlockedReport`, which reads `prompts/agent-router.md` and checks that the `### When you cannot finish the item` subsection names `blocked.item` and that each of the four §8 stop bullets names `report_outcome`. `test/tier1/agent-server.test.ts`: `testReportOutcomeSucceededAnswersNotAccepted`. `test/tier1/mcp-server.test.ts`: `testReportOutcomeSchemaRequiresBlockedItem`, `testReportOutcomeSchemaItemPattern`, `testReportOutcomeSchemaItemAllowsNull`.

### C4. Blocked surfaces (Requirements: 1.8, 1.9, 1.11)

Lives in `src/ls-pagination.ts`, `bin/agent-router.ts`, `src/notify.ts` and `src/continuous-runner.ts`.

```typescript
export function sessionReason(meta: {
  blocked?: Pick<BlockedMeta, 'reason_code'>;
  termination_reason?: string;
}): string;
```

`sessionReason` returns `meta.blocked?.reason_code ?? meta.termination_reason ?? '-'`. `cmdLs` adds a `Reason` column before `Prompt`: `SessionMetaLike` (`bin/agent-router.ts`) gains `termination_reason?: string` and `blocked?: Pick<BlockedMeta, 'reason_code'>` (a type import from `../src/session-files.js`, which the file already imports from), and `padRow` gains a `reason` argument padded to 16 characters; `list_sessions` already returns full `SessionMeta` objects, so no daemon change is needed. The notification needs no new code: `onSessionEnd` in `src/index.ts` already calls `shouldNotify(config.notifyOnSessionEnd, meta.termination_reason)`, which passes for `blocked` when `events` lists it; `src/config.ts:507-514` accepts any non-empty string in `notifyOnSessionEnd.events`, so no config change is needed. `notifySessionEnded` already treats an unknown reason as non-retryable and stops the run with `item_failed`; tests pin both behaviours.

| Input | Result |
|---|---|
| Blocked session with a `reason_code` | Reason cell shows that `reason_code`. |
| Blocked session with no `reason_code` | `blocked`. |
| Completed session, `termination_reason` `merged` | `merged`. |
| Session with neither field | `-`. |
| `events` lists `blocked` | `shouldNotify` is `true` for reason `blocked`. |
| Runner told `blocked` ended its session | Run stops with `item_failed`. |

Tests: `test/tier1/ls-pagination.test.ts`: `testSessionReasonPrefersBlockedReasonCode`, `testSessionReasonFallsBackToTerminationReason`, `testSessionReasonDash`. `test/tier1/notify.test.ts`: `testShouldNotifyBlockedWhenListed`. `test/tier1/continuous-runner.test.ts`: `testBlockedEndStopsRunWithItemFailed` (regression guard, removed in pull request 15).

### C5. GitHub probes (Requirements: 2.1)

Lives in `src/github.ts`.

```typescript
export interface ProbeResult<T> {
  /** HTTP status; 0 when the request timed out. */
  status: number;
  data: T | null;
}

export interface CombinedStatusSummary {
  statuses: Array<{ context: string; state: string }>;
}

export interface CiProbeClient {
  probeCheckRuns(owner: string, repo: string, ref: string): Promise<ProbeResult<CheckRunSummary[]>>;
  probeActionsRuns(owner: string, repo: string, ref: string): Promise<ProbeResult<CheckRunSummary[]>>;
  probeCombinedStatus(owner: string, repo: string, ref: string): Promise<ProbeResult<CombinedStatusSummary>>;
}
```

`createGitHubClient` returns `GitHubClient & CiProbeClient`. `probeCheckRuns` calls `GET /repos/{owner}/{repo}/commits/{ref}/check-runs`; `probeActionsRuns` calls `GET /repos/{owner}/{repo}/actions/runs?head_sha={ref}` and maps each run in the response body to a `CheckRunSummary` (`status` `waiting`, `pending` and `requested` map to `queued`); `probeCombinedStatus` calls `GET /repos/{owner}/{repo}/commits/{ref}/status`. Each probe catches `GitHubApiError` and returns `{ status: err.status, data: null }`; any other error is rethrown.

| Input | Result |
|---|---|
| HTTP `200` | `{ status: 200, data }` with mapped entries. |
| HTTP `403`, `404`, `500` | `{ status, data: null }`, no throw. |
| Request timeout (`GitHubApiError` status `0`) | `{ status: 0, data: null }`. |

Tests: `test/tier1/github.test.ts`: `testProbeCheckRunsReturnsRuns`, `testProbeCheckRunsReturnsStatusOnForbidden`, `testProbeActionsRunsMapsStatuses`, `testProbeCombinedStatusReturnsStatuses`, `testProbeReturnsZeroStatusOnTimeout`.

### C6. Watchdog fallback (Requirements: 2.1, 2.2, 2.3, 2.6)

Lives in `src/check-watchdog.ts`.

```typescript
export const CI_DEGRADED_LOG_INTERVAL_MS = 3_600_000;

export interface CiSignal {
  runs: CheckRunSummary[];
  degraded: boolean;
  blind: boolean;
  /** Fallback sources whose status made the signal unknown (empty unless `blind`). */
  unknownSources: Array<'actions_runs' | 'combined_status'>;
}

export function resolveCiSignal(
  checkRuns: ProbeResult<CheckRunSummary[]>,
  actions: ProbeResult<CheckRunSummary[]> | null,
  combined: ProbeResult<CombinedStatusSummary> | null,
): CiSignal;

export function shouldLogDegraded(lastLoggedAtMs: number | undefined, nowMs: number): boolean;
```

**Definitions (the only place they are stated; the glossary, Requirement 2.6, C7, the tables and the tasks refer here).** When check-runs returns `403` or `404`, the two fallback sources are judged together, because CI is only known when both answered.
- A source *answered* when: the actions runs status is `200`, or `404` (Actions is not enabled for the repo, so a repo with commit statuses only still resolves; an answer that adds no runs); the combined status is `200` (only).
- The *fallback signal is unknown* when either source did not answer (for example a `403`, a transient `500`, or a timeout with status `0`). The failing sources are the signal's `unknownSources`. Nothing is taken from the source that did answer, so the statuses alone never read as the full CI result while the Actions workflows that carry the real CI are unknown (and the reverse).
- A repo is *blind* exactly when its fallback signal is unknown: `CiSignal.blind` is true and `blind_repos` (C7) lists the repo.

`resolveCiSignal` is pure. For check-runs `200` it returns `runs` from check-runs, `degraded` and `blind` both `false` and no `unknownSources`. For `403` or `404` it sets `degraded`; when the fallback signal is known, `runs` is the actions runs (on `200`) plus one run per combined status entry (`pending` becomes `in_progress` with no conclusion, `success` becomes `completed`/`success`, any other state becomes `completed`/`failure`) and `blind` is `false`; when it is unknown, it returns `runs: []`, `blind: true` and the `unknownSources`. For any other check-runs status it returns `runs: []` with `degraded` and `blind` `false` and no `unknownSources`. `shouldLogDegraded` is `true` when nothing was logged yet or when `nowMs - lastLoggedAtMs >= CI_DEGRADED_LOG_INTERVAL_MS`.

`createCheckWatchdog` deps gain `github: GitHubClient & CiProbeClient` and an optional `now?: () => number` (default `Date.now`). In `poll`, `github.getCheckRunsForRef` is replaced by `probeCheckRuns`; on `403` or `404` it also calls `probeActionsRuns` and `probeCombinedStatus`. It then runs the existing `allTerminal`, `summarizeConclusion`, `nudgeKey` and `injectPrompt` steps on `signal.runs`. For a degraded signal it logs `log.warn('ci_signal_degraded', { repo, check_runs_status, blind })` when `shouldLogDegraded` allows it, tracked per repo in a `Map`, and for each entry of `signal.unknownSources` it logs `log.warn('ci_signal_unknown', { repo, source, status })` (`source` is `actions_runs` or `combined_status`), rate-limited per repo and source like the check-runs one. For a check-runs status other than `200`, `403` or `404` (an unknown signal, for example `401`, `500` or a timeout with status `0`) it logs `log.warn('ci_signal_unknown', { repo, source: 'check_runs', status })`, rate-limited per repo and source by the same `shouldLogDegraded` helper and `CI_DEGRADED_LOG_INTERVAL_MS`; a probe never hides an error. The `CheckWatchdog` interface gains `getCiHealth(): { degraded_repos: string[]; blind_repos: string[] }`, sorted. A repo enters `degraded_repos` when its latest check-runs status is `403` or `404`, enters `blind_repos` when also blind, and leaves both when its latest check-runs status is `200` or when the latest poll polled no open registered PR of it (the poll collects the repos it saw and drops the others). A status other than `200`, `403` or `404` leaves its membership unchanged.

| Input | Result |
|---|---|
| check-runs `200` with runs | `runs` from check-runs, not degraded. |
| check-runs `403`, actions `200` with runs | Degraded, `runs` from actions. |
| check-runs `404`, combined `200` with statuses | Degraded, `runs` from statuses. |
| check-runs `403`, both fallbacks `500` | Degraded and blind, `runs: []`, both sources in `unknownSources`. |
| check-runs `403`, actions `500`, combined `200` with all statuses `success` | Degraded and blind, `runs: []` (the statuses alone are not the CI result); `ci_signal_unknown` with `source: 'actions_runs'`; no wake. |
| check-runs `403`, actions `200` with runs, combined `500` | Degraded and blind, `runs: []`; `ci_signal_unknown` with `source: 'combined_status'`. |
| check-runs `403`, actions `404`, combined `200` with statuses | Degraded, not blind, `runs` from the statuses (Actions is not enabled). |
| check-runs `500` | `runs: []`, not degraded, no fallback call; `ci_signal_unknown` logged. |
| Second degraded poll 10 minutes after the first | Not logged. |
| Second `500` poll 10 minutes after the first | Not logged again. |

Tests: `test/tier1/check-watchdog.test.ts`: `testResolveCiSignalUsesCheckRunsOn200`, `testResolveCiSignalFallsBackOn403`, `testResolveCiSignalFallsBackOn404`, `testResolveCiSignalBlindWhenFallbacksFail`, `testResolveCiSignalUnknownWhenOneFallbackFails` (both directions, with all-success statuses beside a failing actions answer), `testResolveCiSignalActions404StillUsesCombinedStatus`, `testResolveCiSignalUnknownOn500`, `testShouldLogDegradedWindow`, `testPropertyDegradedLogRateLimit`, `testPollWakesSessionOnFallbackResults`, `testPollLogsDegradedOncePerInterval`, `testCiHealthListsDegradedAndBlindRepos`, `testCiHealthClearsRepoAfterCheckRuns200`, `testCiHealthDropsRepoWithoutPolledPrs`, `testCiHealthKeepsRepoOnUnknownStatus`, `testPollLogsUnknownCheckRunsStatus`.

### C7. Health reporting (Requirements: 2.4, 2.5)

Lives in `src/health.ts`, `src/server.ts` and `src/index.ts`.

`HealthState` gains `ciHealth?: { degraded_repos: string[]; blind_repos: string[] }`; `HealthResponseBody` gains optional `degraded_repos` and `blind_repos`; `buildHealthResponse` copies both into the body when `ciHealth` is present and omits them otherwise, so existing health tests are unchanged. `HealthDeps` (`src/server.ts:17`) gains `ciHealth?: () => { degraded_repos: string[]; blind_repos: string[] }` and the `/health` handler passes its result into the state. `src/index.ts` sets `ciHealth: () => checkWatchdog.getCiHealth()` in the `health` object it passes to the server; `checkWatchdog` is created before that object (`src/index.ts:958`).

| Input | Result |
|---|---|
| `ciHealth` lists `acme/api` as degraded | Body has `degraded_repos: ['acme/api']`. |
| `ciHealth` lists `acme/api` as blind | Body has `blind_repos: ['acme/api']`. |
| `ciHealth` absent | Neither field in the body. |

Tests: `test/tier1/health.test.ts`: `testHealthIncludesCiRepoLists`, `testHealthOmitsCiRepoListsWhenAbsent`.

### C8. CI-start nudge (Requirements: 3.1, 3.2, 3.3, 3.4)

Lives in `src/check-watchdog.ts`.

```typescript
export const CI_START_NUDGE_DELAY_MS = 900_000;
export const CI_START_NUDGE_SHA_LENGTH = 7;

export interface CiStartObservation {
  checkRunsStatus: number;
  checkRunCount: number;
  combinedStatus: number | null;
  statusCount: number | null;
}

export function evaluateCiStartNudge(input: {
  observation: CiStartObservation;
  firstEmptyAt: number | undefined;
  nudged: boolean;
  now: number;
}): { due: boolean; firstEmptyAt: number | undefined };

export function ciStartNudgePrompt(headSha: string): string;
```

An observation is empty when check-runs is `200` with `0` runs and the combined status is `200` with `0` statuses. If it is not empty, the result is `{ due: false, firstEmptyAt: undefined }`. If it is empty, `firstEmptyAt` becomes `input.firstEmptyAt ?? input.now` and `due` is `true` when `nudged` is `false` and `now - firstEmptyAt >= CI_START_NUDGE_DELAY_MS`. `ciStartNudgePrompt` returns `CI did not start on <sha>. Call report_outcome with outcome blocked.` with `<sha>` the first `CI_START_NUDGE_SHA_LENGTH` characters of `headSha`. In `poll`, when check-runs returns `200` with no runs the watchdog also calls `probeCombinedStatus`, passes both statuses to `evaluateCiStartNudge`, and keeps `firstEmptyAt` per `<repo>@<headSha>` in a `ciStartEmptySince` map. Whenever check-runs returns anything other than `200` with zero runs, `poll` deletes that map entry without calling `probeCombinedStatus`, so a `403`, `404`, `500` or a check-runs result with runs restarts the count. When `probeCombinedStatus` returns a status other than `200` the watchdog logs `log.warn('ci_signal_unknown', { repo, source: 'combined_status', status })`, rate-limited per repo and source as in C6, in addition to restarting the count. When `due`, it calls `sessionMgr.injectPrompt(sessionId, ciStartNudgePrompt(headSha), 'router')`, then adds the key to a `ciStartNudged` set and deletes the map entry; an `injectPrompt` failure is caught by the existing handler and the nudge is retried at the next poll. The nudge applies only to sessions with a registered open PR, because the poll loop starts there.

| Input | Result |
|---|---|
| Empty for 15 minutes, not nudged | `due: true`. |
| Empty for 14 minutes | `due: false`, `firstEmptyAt` kept. |
| Combined status `500` | `due: false`, `firstEmptyAt: undefined`. |
| Combined status `200` with one status | `due: false`, `firstEmptyAt: undefined`. |
| Empty 10 minutes, then check-runs `403`, then empty 5 minutes | Entry deleted at the `403`; `firstEmptyAt` restarts; no nudge. |
| Empty for an hour, already nudged | `due: false`. |

Tests: `test/tier1/check-watchdog.test.ts`: `testNudgeDueAfterDelay`, `testNudgeNotDueBeforeDelay`, `testNudgeCountRestartsOnNon200`, `testNudgeSuppressedWhenStatusesPresent`, `testNudgeNotRepeatedForNudgedSha`, `testCiStartNudgePromptText`, `testPropertyCiStartNudgeThreshold`, `testPollInjectsCiStartNudgeOnce`, `testPollNoNudgeWhenStatusesExist`, `testPollNoNudgeWhenCombinedStatusFails`, `testPollCiStartCountRestartsOnCheckRunsNon200`, `testPollLogsUnknownCombinedStatusOncePerInterval`.

### C9. ROADMAP items (Requirements: 4.1, 4.2)

Lives in `src/roadmap.ts`.

```typescript
export interface RoadmapTask {
  text: string;
  checked: boolean;
  line: number;
  item?: string;
}

export function pickFirstOpenItem(
  tasks: readonly RoadmapTask[],
  held?: ReadonlySet<string>,
): (RoadmapTask & { item: string }) | null;

export function unnamedOpenTasks(tasks: readonly RoadmapTask[]): RoadmapTask[];
```

`parseRoadmap` keeps its return type. While scanning lines it tracks the current item: a line matching `/^###\s+(\d+[a-z]?)\.(\s|$)/` sets it to the captured id, any other `###` heading (a line matching `/^###\s/` that is not an item heading, such as `### Notes`) clears it, and no other line changes it (a `####` or deeper heading is a sub-section of the current item: `/^###\s/` does not match it, so a `#### Notes` under an item heading leaves the item in force and its checkboxes keep it), so each checkbox task's `item` is the id of the nearest preceding `###` heading when that heading is an item heading, and is left out otherwise (so a checkbox under `### Notes` cannot inherit an already-checked item that `pickFirstOpenItem` would return again, and existing `toEqual` assertions still hold). `pickFirstOpenItem` returns the first task that is unchecked, has an `item` and whose `item` is not in `held` (default empty). `findNextTask` stays as it is, and `unnamedOpenTasks(tasks)` returns the unchecked tasks that have no `item`; the runner and the one-shot path log each of them (line number and text, warn level) every time they pick, so a ROADMAP whose open tasks lack an item heading is never skipped silently.

| Input | Result |
|---|---|
| `### 151a. Title` then `- [ ] Complete` | Task with `item: '151a'`. |
| `### 42. Title` then `- [x] Complete` | Task with `item: '42'`, `checked: true`. |
| Checkbox before any item heading | No `item` field. |
| `### 151a. Title` then `### Notes` then `- [ ] Complete` | No `item` field (the `### Notes` heading clears the current item). |
| `### 151a. Title` then `## Completed` then `- [ ] Complete` | Task with `item: '151a'` (a `##` heading does not change the current item). |
| First unchecked task is held | The next unchecked task with an `item`. |

Tests: `test/tier1/roadmap.test.ts`: `testParseRoadmapSetsItemFromHeading`, `testParseRoadmapKeepsLetterSuffix`, `testParseRoadmapLeavesItemUnsetWithoutHeading`, `testParseRoadmapClearsItemAtNonItemHeading`, `testParseRoadmapDeeperHeadingKeepsItem`, `testPickFirstOpenItemSkipsCheckedAndItemless`, `testPickFirstOpenItemSkipsHeld`, `testUnnamedOpenTasksListsUncheckedWithoutItem`, `testPropertyParseRoadmapItem`.

### C10. Item prompt and meta (Requirements: 4.3, 4.10, 5.3, 1.17)

Lives in `src/prompt.ts`, `src/session-mgr.ts`, `src/session-files.ts` and `src/session-outcome.ts`.

```typescript
export function composeCronPrompt(
  promptFileContent: string,
  repo: string,
  item?: { id: string; held: readonly string[] },
): string;
```

`SessionMeta` gains `item?: string`. `SessionManager.createSession(originalPrompt, repo?, readRepos?, item?)` gains an optional fourth parameter; when given, `createSession` writes `item` to meta with its own `updateMeta` call straight after the `repo` update (`src/session-mgr.ts:1194-1196`), which runs only when `repo` is defined, so `item` is stored whether or not a `repo` is passed. This task also lands the sink's `item_mismatch` rejection (C3, Requirement 1.17): `createSessionOutcomeSink` in `src/session-outcome.ts` rejects a blocked report whose `item` differs from `readMeta(sessionId).item` when both are set, logs `log.warn` with the reason code `item_mismatch`, and leaves the session active, because a session the daemon gave an item must not hold a different one — `deriveHolds` would leave the picked `meta.item` unheld and the runner would pick it again until `repeated_failure` stops the run (see the ordering note in C3). `composeCronPrompt` without `item` returns exactly what it returns today. With `item` it inserts, between the `Repository:` line and the prompt-file content, a blank line, `Work on ROADMAP item <id>.`, and, when `held` is not empty, `Held items (skip these): <ids joined by ", ">.`.

`prompts/agent-router.md` §2 "Roadmap Selection" (lines 48-52) today says the agent MUST select the first unchecked entry itself, which would contradict that line and send the agent to a held item. Task 9.1 rewrites §2 so it says: when the session message contains `Work on ROADMAP item <id>.` the agent MUST implement exactly that item, MUST NOT work on any id named after `Held items (skip these):`, and MUST NOT select another entry; only when the message has no such line (a webhook- or CLI-started session) does it select the first unchecked entry as before. The one-PR-per-session rule and the `Spec:` line rules that follow in §2 stay unchanged.

| Input | Result |
|---|---|
| `item` `{ id: '151b', held: [] }` | Prompt contains `Work on ROADMAP item 151b.` and no skip list. |
| `item` `{ id: '151b', held: ['151a', '152'] }` | Also `Held items (skip these): 151a, 152.`. |
| No `item` | Output identical to today. |
| `createSession(..., '151b')` | `meta.item` is `151b`. |

Tests: `test/tier1/prompt.test.ts`: `testComposeCronPromptNamesItem`, `testComposeCronPromptListsHeldItems`, `testComposeCronPromptWithoutItemUnchanged`, `testPromptDefersItemChoiceToDaemon` (reads `prompts/agent-router.md` and checks that §2 names `Work on ROADMAP item` and `Held items (skip these)` and no longer says the agent selects the first entry unconditionally). `test/tier1/session-item.test.ts` [new]: `testCreateSessionWritesItem`, `testCreateSessionWithoutItemOmitsField`.

### C11. Runner item selection (Requirements: 4.3, 4.7, 4.8, 4.9)

Lives in `src/continuous-runner.ts`.

`_continueRun` (`src/continuous-runner.ts:183`) has the only `findNextTask` call (`:260`); the runner replaces it with `pickFirstOpenItem(tasks)` and removes the then-unused `findNextTask` import (`:19`; the function stays exported from `src/roadmap.ts`). `startRun` (`src/continuous-runner.ts:333`) has no pick today: it parses the ROADMAP only to count unchecked tasks (`:368`), so the runner adds a `pickFirstOpenItem(tasks)` call on those parsed tasks. In `handleCronFire` the comment `Run is already stopped with 'item_failed' inside startRun` (`src/index.ts:323`) becomes false, since a failed ROADMAP fetch now throws before any run is recorded; it is rewritten to say so. At both spawn sites, when the pick returns a task, the runner calls `sessionMgr.createSession(composeCronPrompt(promptContent, repo, { id: next.item, held: [] }), repo, undefined, next.item)`. When it returns `null`, `_continueRun` stops the run with `queue_empty` as before. At both sites the runner logs each task from `unnamedOpenTasks(tasks)` at warn level before it picks.

`startRun` now fetches the ROADMAP before creating run state. When the fetch fails it logs the error and throws without creating a session or a run record (the run is not recorded, because the run map entry is created after the fetch). When no open item exists it creates the run state, calls `_stopRun(repo, 'queue_empty')` and returns without creating a session.

| Input | Result |
|---|---|
| ROADMAP with open `151a` | Session created with `meta.item` `151a` and prompt line. |
| ROADMAP fetch fails in `startRun` | Throws; `createSession` not called. |
| All tasks checked in `startRun` | Run recorded stopped with `queue_empty`; `createSession` not called. |
| All tasks checked after a merge | Run stops with `queue_empty`. |

Tests: `test/tier1/continuous-runner.test.ts`: `testRunnerPassesItemToCreateSession`, `testRunnerPromptNamesItem`, `testStartRunThrowsOnRoadmapFetchFailure`, `testStartRunStopsQueueEmptyWithoutOpenItem`, `testContinuationStopsQueueEmptyWithoutOpenItem`, `testRunnerLogsSkippedTaskWithoutItem`.

### C12. One-shot item selection (Requirements: 4.4, 4.5, 4.6, 4.9, 5.9)

Lives in `src/one-shot-item.ts` [new] and `src/index.ts`.

```typescript
export type OneShotPick =
  | { kind: 'picked'; item: string; held: string[] }
  | { kind: 'none' }
  | { kind: 'all_held' }
  | { kind: 'run_held' }
  | { kind: 'fetch_failed'; error: string };

export function pickOneShotItem(deps: {
  github: Pick<GitHubClient, 'getFileContents'>;
  log: Logger;
  repo: string;
  roadmapPath?: string;
  baseBranch?: string;
  sessions?: readonly SessionMeta[];
}): Promise<OneShotPick>;

/** Returns the new session id, or `null` when no session was created. */
export function fireOneShotCron(deps: {
  github: Pick<GitHubClient, 'getFileContents'>;
  sessionMgr: Pick<SessionManager, 'createSession'>;
  log: Logger;
  repo: string;
  promptContent: string;
  markFired: () => void;
  roadmapPath?: string;
  baseBranch?: string;
  sessions?: readonly SessionMeta[];
}): Promise<string | null>;
```

`pickOneShotItem` splits `repo` at the slash, fetches `roadmapPath ?? 'ROADMAP.md'` at `baseBranch ?? 'development'` with `getFileContents`, parses it and picks the first open item. A thrown fetch error gives `fetch_failed`. Before it picks, it logs each task from `unnamedOpenTasks` at warn level (C9). Pull request 11 returns `picked`, `none` or `fetch_failed`; pull request 16 adds `sessions` and the `all_held` and `run_held` kinds (C13). `fireOneShotCron` holds the decision the one-shot branch of `handleCronFire` (`src/index.ts:256`) needs, so it can be tested: it calls `pickOneShotItem`; on `picked` it calls `sessionMgr.createSession(composeCronPrompt(promptContent, repo, { id, held }), repo, undefined, id)`, then `markFired()`, and returns the session id; on any other kind it logs the kind and returns `null` without calling `createSession` or `markFired`. A `createSession` rejection propagates to the existing `try`/`catch` in `handleCronFire`. `handleCronFire` calls it with `repoConfig?.roadmapPath`, `repoConfig?.baseBranch` and `markFired: () => db.setLastFiredAt(cronEntry.name, Math.floor(Date.now() / 1000))`, and keeps its `Cron session created` log. `handleCronFire` and `setupCronJobs` gain a `github: GitHubClient` argument, passed at the three call sites in `src/index.ts` (`:243`, `:1011`, `:1129`). No existing test fires the one-shot branch (`test/tier2/config-reload.test.ts` stubs `handleCronFire`).

| Input | Result |
|---|---|
| ROADMAP with open `152` | `{ kind: 'picked', item: '152', held: [] }`. |
| `getFileContents` throws | `{ kind: 'fetch_failed', error }`; no session. |
| Every task checked | `{ kind: 'none' }`; no session. |
| No repo config | Defaults `ROADMAP.md` and `development`. |
| `fireOneShotCron` with a fetch failure | Returns `null`; `createSession` and `markFired` not called. |
| `fireOneShotCron` with an open item | `createSession` called with the item; `markFired` called once; returns the session id. |
| Item `151a` held (pull request 16) | Picks the next item, `held: ['151a']`. |
| Run-wide hold (pull request 16) | `{ kind: 'run_held' }`; no session. |

Tests: `test/tier1/one-shot-item.test.ts` [new]: `testPickOneShotItemReturnsFirstOpen`, `testPickOneShotItemFetchFailure`, `testPickOneShotItemNoOpenItem`, `testPickOneShotItemDefaultsWithoutRepoConfig`, `testPickOneShotItemLogsSkippedTaskWithoutItem`, `testFireOneShotCronCreatesSessionWithItem`, `testFireOneShotCronSkipsOnFetchFailure`, `testFireOneShotCronSkipsWhenNoOpenItem`, `testPickOneShotItemSkipsHeldItem`, `testPickOneShotItemRunHeld`, `testPickOneShotItemAllHeld`. The call from `handleCronFire` in `src/index.ts` is not unit-tested (shortcut: `handleCronFire` is private to `src/index.ts`, which starts the daemon when imported; `fireOneShotCron` carries the logic).

### C13. Hold derivation and release (Requirements: 5.1, 5.2, 5.10, 5.11)

Lives in `src/holds.ts` [new] and `src/session-files.ts`.

```typescript
export interface Holds {
  items: ReadonlySet<string>;
  runHeld: boolean;
}

export function deriveHolds(sessions: readonly SessionMeta[], repo: string): Holds;

export function releaseHolds(
  files: Pick<SessionFiles, 'listSessions'> & BlockedReleaseWriter,
  repo: string,
  item: string | undefined,
  nowSec: number,
): number;

/** True when the two newest sessions of `repo` that name `item` both ended blocked and the older one was released. */
export function isRepeatBlocked(sessions: readonly SessionMeta[], repo: string, item: string): boolean;

// a narrow interface, NOT a member of SessionFiles, so no existing SessionFiles test double changes
export interface BlockedReleaseWriter {
  writeBlockedReleasedAt(sessionId: string, releasedAt: number): void;
}
// createSessionFiles returns SessionFiles & BlockedReleaseWriter
```

`deriveHolds` considers only sessions whose `repo` equals `repo`. `runHeld` is `true` when any such session has `status` `blocked`, a `blocked` object with no `item` and no `released_at`. For each item id found in `meta.item` or `blocked.item`, the newest session (by `created_at`) that names it decides: the item is held when that session has `status` `blocked`, `blocked.item` equal to the id and no `blocked.released_at`. `releaseHolds` calls `writeBlockedReleasedAt(session_id, nowSec)` for each session of `repo` that is `blocked`, has no `released_at`, and (when `item` is given) has `blocked.item === item`; with `item` undefined it releases every such session including run-wide holds. It returns the count released. `isRepeatBlocked` considers only sessions of `repo` that name `item` in `meta.item` or `blocked.item`, orders them by `created_at` (newest first), and is `true` when the first two both have `status` `blocked` and the second has a `blocked.released_at`: the operator released the item, the run picked it again, and it blocked again. `writeBlockedReleasedAt` reads `meta.json`, throws `Error('Session <id> has no blocked object')` when `blocked` is absent, sets `blocked.released_at` and writes atomically, regardless of session status (modelled on `writeWorktreeReapedAt`).

| Input | Result |
|---|---|
| Newest session for `151a` ended blocked, no `released_at` | `151a` held. |
| Same, with `released_at` set | Not held. |
| A later session for `151a` ended `completed` | Not held. |
| Blocked session with no `item`, no `released_at` | `runHeld: true`. |
| Blocked session of another repo | Ignored. |
| Two newest sessions for `151a` both blocked, the older with `released_at` | `isRepeatBlocked` is `true`. |
| Two newest sessions for `151a` both blocked, the older without `released_at` | `isRepeatBlocked` is `false`. |
| Newest session for `151a` blocked, the one before it `completed` or timed out | `isRepeatBlocked` is `false`. |
| `releaseHolds(..., '151a', now)` | Only sessions blocked on `151a` released; run-wide hold stays. |
| `releaseHolds(..., undefined, now)` | Every unreleased blocked session of the repo released. |

Tests: `test/tier1/holds.test.ts` [new]: `testDeriveHoldsItemHeldWhenNewestBlocked`, `testDeriveHoldsIgnoresReleased`, `testDeriveHoldsLaterSessionClearsHold`, `testDeriveHoldsRunWideHold`, `testDeriveHoldsIgnoresOtherRepos`, `testPropertyDeriveHolds`, `testReleaseHoldsSingleItem`, `testReleaseHoldsAllIncludingRunWide`, `testReleaseHoldsItemLeavesRunWideHold`, `testIsRepeatBlockedAfterRelease`, `testIsRepeatBlockedFalseWithoutRelease`, `testIsRepeatBlockedFalseAfterOtherEnd`. `test/tier1/session-files.test.ts`: `testWriteBlockedReleasedAtOnTerminalSession`, `testWriteBlockedReleasedAtWithoutBlockedThrows`.

### C14. Runner holds (Requirements: 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8)

Lives in `src/continuous-runner.ts`.

`ContinuousRunStopReason` gains `'all_held'`, `'run_held'` and `'repeat_blocked'`, and `_stopRun` logs them at warn level. `ContinuousRunnerDeps` gains the required `sessionFiles: Pick<SessionFiles, 'listSessions' | 'readMeta'>`, and `src/index.ts` passes the daemon's `sessionFiles`; every runner test double supplies one.

Selection: `_continueRun` and `startRun` call `deriveHolds(sessionFiles.listSessions(), repo)` before picking. When `runHeld` is `true` the run stops with `run_held`. Otherwise they call `pickFirstOpenItem(tasks, holds.items)` and pass `held: [...holds.items].sort()` to `composeCronPrompt`. When it returns `null`, the run stops with `all_held` if any unchecked task has an `item`, else with `queue_empty`. `startRun` records the stop the same way as in C11 and returns.

Blocked end: `notifySessionEnded` handles reason `blocked` before the non-retryable check. It reads `sessionFiles.readMeta(sessionId).blocked?.item` (a read failure counts as no item) and clears `current_session_id`. Repeat detection reads the disk, not run state: if the item is defined and `isRepeatBlocked(sessionFiles.listSessions(), repo, item)` is `true` (the two newest sessions naming the item both ended blocked and the older one was released by `unhold`), it stops with `repeat_blocked`. Run state cannot decide this: a held item is never picked again until released, and the usual path after `unhold` is `agent-router start-continuous`, which creates a fresh run state. Otherwise it adds one to `consecutive_failures`, stops with `repeated_failure` (and calls `notify`) when the count reaches `REPEATED_FAILURE_LIMIT`, stops with `operator_request` when a stop was requested, and else calls `_scheduleContinuation(repo, state, 0, false, true)`. `_scheduleContinuation` and `_continueRun` gain an `afterBlocked` option that skips the no-progress check, like `retry`, without marking the spawn trigger `retry`. `ContinuousRunnerDeps.sessionFiles` therefore needs `listSessions`, which it already lists.

| Input | Result |
|---|---|
| `151a` held, `151b` open | Session for `151b`; prompt lists `Held items (skip these): 151a.`. |
| Every open item held | Stop `all_held`. |
| Run-wide hold | Stop `run_held`. |
| `151a` blocked, released by `unhold`, picked by a new run and blocked again | Stop `repeat_blocked`; the end is not added to `consecutive_failures`. |
| `151a` blocked and not released, then a later session ends blocked for `151a` (for example a stale pick) | No `repeat_blocked`: the older session has no `released_at`. |
| `151a` blocked, released, then a session for `151a` ended `completed` or timed out, then blocked again | No `repeat_blocked`; the session in between is the older one of the two newest. |
| Third consecutive failure is a blocked end | Stop `repeated_failure`. |
| Blocked end, ROADMAP unchanged | Next item starts; no `no_progress`. |
| Blocked end with no `item` | Next `_continueRun` stops `run_held`. |

Tests: `test/tier1/continuous-runner.test.ts`: `testRunnerSkipsHeldItemAndListsSkipList`, `testRunnerStopsAllHeld`, `testRunnerStopsRunHeld`, `testStartRunStopsAllHeld`, `testStartRunStopsRunHeld`, `testBlockedEndContinuesWithoutNoProgressCheck`, `testBlockedEndStopsRepeatBlocked` (session files on disk: blocked, released, blocked again; a fresh run state), `testBlockedEndsCountTowardRepeatedFailure`, `testBlockedEndAfterOtherEndDoesNotStopRepeatBlocked`, `testBlockedEndWithoutItemDoesNotMatchRepeat`. `testBlockedEndStopsRunWithItemFailed` is removed in pull request 15.

### C15. `unhold` command (Requirements: 5.10, 5.11, 5.12, 5.13, 5.14, 5.16)

Lives in `src/cli-server.ts`, `src/unhold-cli.ts` [new], `src/index.ts` and `bin/agent-router.ts`.

`CliRequest['op']` gains `'unhold'`. The handler requires a non-empty string `repo`, accepts an optional non-empty string `item`, looks `repo` up in `getConfig().repos` and throws `Repo "<repo>" is not configured` when absent, calls `releaseHolds({ listSessions: () => sessionFiles.listSessions(), writeBlockedReleasedAt: (id, t) => blockedReleaseWriter.writeBlockedReleasedAt(id, t) }, repo, item, Math.floor(Date.now() / 1000))` and returns `{ ok: true, released: <count> }`. The deps object of `createCliServer` (`src/cli-server.ts:72`) gains the optional `blockedReleaseWriter?: BlockedReleaseWriter` (so no existing caller or test double of `createCliServer` changes), `src/index.ts` passes the daemon's session files, and the handler throws `unhold is not available` when it is absent, and throws `unhold is not configured` when the optional `getConfig` dep of `createCliServer` is absent, as `start_continuous` throws `Continuous runner not configured` when its deps are absent (`src/cli-server.ts:120`). It does not call the continuous runner. `src/unhold-cli.ts` exports the pure `parseUnholdArgs(args: string[]): { repo: string; item?: string } | { error: string }` (it parses `--repo` and an optional `--item`, validates `--item` against `ITEM_ID_PATTERN` (error text `Error: --item must be a ROADMAP item id such as 152 or 151a, got "<item>"`, so a typo such as `151A` is refused instead of releasing nothing), validates `owner/name` exactly as `cmdStartContinuous` does and returns the error text `Error: --repo must be in "owner/name" format, got "<repo>"`; when `--repo` is missing or empty it returns the usage text `Usage: agent-router unhold --repo <owner/repo> [--item <id>]` as the error, which `cmdUnhold` writes to stderr before exiting with code `1`, as `cmdStartContinuous` does) and `formatUnholdOutput(repo: string, released: number): string` (`Released <n> hold(s) for <repo>.`), because `bin/agent-router.ts` calls `main()` on import and a test cannot import it. `bin/agent-router.ts` gains `cmdUnhold(args)`, which calls them, sends `{ op: 'unhold', repo, item }` and prints the result; the help text and the subcommand switch list it.

| Input | Result |
|---|---|
| `unhold --repo my-org/my-repo --item 151a` | `released` counts the `151a` blocked sessions. |
| `unhold --repo my-org/my-repo` | Releases every unreleased blocked session of the repo. |
| Repo not in config | Daemon error `Repo "<repo>" is not configured`; CLI prints it and exits `1`. |
| `--item 151A` | CLI prints the `--item` error, exit `1`, no request sent. |
| `--repo` without a slash | CLI prints `Error: --repo must be in "owner/name" format, got "<repo>"`, exit `1`, no request sent. |
| Run stopped `all_held` | Still stopped after `unhold`. |

Tests: `test/tier1/cli-unhold.test.ts` [new]: `testUnholdReleasesNamedItem`, `testUnholdWithoutItemReleasesAll`, `testUnholdUnknownRepoErrors`, `testUnholdLeavesStoppedRunStopped`. `test/tier1/unhold-cli.test.ts` [new]: `testParseUnholdArgsRejectsBadRepo` (error text, no request built), `testParseUnholdArgsRejectsBadItem`, `testParseUnholdArgsAcceptsItem`, `testFormatUnholdOutput`.

## Data Models

- **`BlockedMeta`** (C1): `{ item?: string; reason_code?: string; question?: string; options?: string[]; needs?: BlockedNeeds; released_at?: number }`, stored under `blocked` in `meta.json`; `options` are choice strings, `released_at` is Unix seconds.
- **`SessionMeta`** additions: `status` and `termination_reason` gain `'blocked'`; `blocked?: BlockedMeta`; `item?: string` (the ROADMAP item the session was started for).
- **`ProbeResult<T>`, `CombinedStatusSummary`, `CiProbeClient`** (C5): see C5.
- **`CiSignal`** (C6): `{ runs: CheckRunSummary[]; degraded: boolean; blind: boolean; unknownSources: Array<'actions_runs' | 'combined_status'> }`.
- **`CiStartObservation`** (C8): `{ checkRunsStatus; checkRunCount; combinedStatus; statusCount }`.
- **`RoadmapTask`** addition (C9): `item?: string`.
- **`OneShotPick`** (C12) and **`Holds`** (C13): see those components.
- **`ContinuousRunStopReason`** additions (C14): `'all_held'`, `'run_held'`, `'repeat_blocked'`.

Backward compatibility: readers that do not know `blocked` or `item` ignore them. A `meta.json` with `status: 'blocked'` read by an older daemon still reads: `updateMeta` in `src/session-files.ts` never consults `VALID_STATUSES` (`isValidStatus` is unused). The older daemon refuses non-reaper `updateMeta` patches on a session whose `status` is not `active` (`src/session-files.ts:239-248`), and its `canCronRefire` returns `false` for `blocked` (`default: return false`), so it blocks a cron re-fire after a blocked session; run the new daemon only.

## Correctness Properties

### Property 1: Blocked report parsing
*For any* `blocked` object whose `item` is absent, `null` or a string matching `ITEM_ID_PATTERN`, whose `question` and `reason_code` are absent or non-empty strings, whose `needs` is absent or in `BLOCKED_NEEDS_VALUES` and whose `options` are absent or an array of strings, `parseBlockedReport` returns an object that keeps the given `item`, `question`, `reason_code` and `needs`, keeps the non-empty options in order up to `BLOCKED_OPTIONS_MAX_COUNT` entries cut to `BLOCKED_OPTION_MAX_LENGTH` characters, and has no `released_at`; *for any* object whose `options` contains a non-string, whose `needs` is present and not in `BLOCKED_NEEDS_VALUES`, or whose `item` is a non-empty string that does not match `ITEM_ID_PATTERN`, it returns `null`. (An empty-string `item`, `question` or `reason_code` is left out and is outside the generators of the first clause, as the table of C1 says.)
**Validates: Requirements 1.2, 1.3, 1.12**

Test: `test/tier1/session-files.test.ts`: `testPropertyParseBlockedReport`.

### Property 2: Degraded log rate limit
*For any* `lastLoggedAtMs` and `nowMs`, `shouldLogDegraded` is `true` exactly when `lastLoggedAtMs` is undefined or `nowMs - lastLoggedAtMs >= CI_DEGRADED_LOG_INTERVAL_MS`, so at most one log falls in any 3600000 ms window.
**Validates: Requirements 2.3**

Test: `test/tier1/check-watchdog.test.ts`: `testPropertyDegradedLogRateLimit`.

### Property 3: CI-start nudge threshold
*For any* sequence of observations for one head SHA, `evaluateCiStartNudge` reports `due` only when every observation since `firstEmptyAt` was empty (check-runs `200` with `0` runs and combined status `200` with `0` statuses), at least `CI_START_NUDGE_DELAY_MS` has passed, and the SHA was not yet nudged.
**Validates: Requirements 3.1, 3.2, 3.3**

Test: `test/tier1/check-watchdog.test.ts`: `testPropertyCiStartNudgeThreshold`.

### Property 4: ROADMAP item extraction
*For any* ROADMAP content built from `### <id>.` headings with `<id>` matching `[0-9]+[a-z]?`, other `###` heading lines (which clear the current item), `####` heading lines (which do not) and checkbox lines, every checkbox task's `item` equals the id of the nearest preceding `###` heading when that heading is an item heading, and tasks before the first `###` heading or under a non-item `###` heading have no `item`.
**Validates: Requirements 4.1, 4.2**

Test: `test/tier1/roadmap.test.ts`: `testPropertyParseRoadmapItem`.

### Property 5: Hold derivation
*For any* list of sessions and any repo, `deriveHolds` holds an item exactly when the newest session of that repo naming the item has `status` `blocked`, that item in `blocked.item` and no `released_at`; a session with `released_at` set never holds an item, and a session of another repo never holds one.
**Validates: Requirements 5.1, 5.2**

Test: `test/tier1/holds.test.ts`: `testPropertyDeriveHolds`.

### Requirements not covered by a property

- 1.1 and 1.4-1.11: side effects on the session manager, MCP schema, cron guard, CLI output and runner; covered by the example tests named in C2, C3, C4 and C1.
- 2.1, 2.2, 2.4, 2.5: HTTP fallback, unknown status and health lists; covered by the probe, `resolveCiSignal`, poll and health example tests.
- 4.3-4.8: item selection through the runner and the one-shot path; covered by the runner and `pickOneShotItem` example tests.
- 5.3-5.14: runner stops, skip list, release and CLI behaviour; covered by the runner, release and `unhold` example tests.

## Error Handling

| Component | Error condition | Behavior | Error type, message and exit code | Criterion |
|---|---|---|---|---|
| C2 | `blockSession` for a session not in the registry | Throws | `Error: No active session found: <id>` | 1.1 |
| C2 | `blockSession` for a session whose meta status is not `active` | Throws | `Error: Session <id> is not active` | 1.13 |
| C3 | `blocked` report with non-string options, a bad `needs` or a non-object `blocked` | Sink returns `false`, session stays active | Tool answer `{ ok: false, accepted: false }` | 1.3 |
| C2 | `completeSession` for a session whose meta status is `blocked` | Throws | `Error: Session <id> already ended blocked` | 1.15 |
| C3 | Report for a session that already ended or is in its grace period | Sink returns `false` | Tool answer `{ ok: false, accepted: false }` | 1.13 |
| C3 | `blocked` report whose `item` is not an item id (`"151A"`, `"item 151a"`, an object) or whose `item` differs from the session's `meta.item` (`item_mismatch`, logged with `log.warn`) | Sink returns `false`, session stays active | Tool answer `{ ok: false, accepted: false }` | 1.3, 1.17 |
| C3 | `blockSession` rejects after the sink returned `true` | Logged with `log.error` | No exception to the agent | 1.1 |
| C5 | Probe gets a non-2xx status | Returns `{ status, data: null }` | No exception | 2.1 |
| C6 | check-runs status other than `200`, `403`, `404` | Unknown signal, no fallback, `ci_signal_unknown` warn rate-limited per repo and source | No exception | 2.2 |
| C6 | check-runs `403` or `404` and the fallback signal is unknown (definitions in C6) | `runs: []`, blind, no wake, `ci_signal_unknown` with each `unknownSources` entry as `source` | No exception | 2.6 |
| C8 | Combined status other than `200` during the CI-start count | Count restarts, `ci_signal_unknown` warn rate-limited per repo and source | No exception | 3.4 |
| C6 | Poll throws (token or network) | Existing handler logs a warning and retries next poll | No exception | 2.1 |
| C8 | `injectPrompt` throws while sending the nudge | Existing handler logs; SHA not marked nudged | No exception | 3.1 |
| C11 | ROADMAP fetch fails in `startRun` | Logs, throws, no session | The `GitHubApiError` or `Error` from `getFileContents` | 4.7 |
| C12 | ROADMAP fetch fails on the one-shot path | Logs, `fireOneShotCron` returns `null`, no session, no `setLastFiredAt` | No exception | 4.5 |
| C13 | `writeBlockedReleasedAt` on a session with no `blocked` | Throws | `Error: Session <id> has no blocked object` | 5.10 |
| C15 | `unhold` for an unconfigured repo | Daemon error answer | `Repo "<repo>" is not configured`, CLI exit `1` | 5.12 |
| C15 | `--repo` not `owner/name` | CLI refuses before any request | `Error: --repo must be in "owner/name" format, got "<repo>"`, exit `1` | 5.13 |
| C1 | Reaper or `agent-router prune-sessions` deleted the directory of a blocked session with no `blocked.released_at` | Hold dropped; `blocked_hold_pruned` warn (reaper log, or stderr line after a successful `rmSync`, not on `--dry-run`) with the session id and item | No exception | 5.15, 5.17 |
| C15 | `--item` is not an item id | CLI refuses before any request | `Error: --item must be a ROADMAP item id such as 152 or 151a, got "<item>"`, exit `1` | 5.16 |

## Testing Strategy

| Category | Component | Strategy | Framework |
|---|---|---|---|
| Pure logic | C1, C6, C8, C9, C13 | Example tests plus property tests for parsing, rate limit, nudge threshold, item extraction and hold derivation | vitest, fast-check |
| Session manager | C2 | Real `createSessionManager` with fake ACP client and real session files in a temp directory | vitest |
| Sink | C3 | Stub session manager; the sink tests call `createSessionOutcomeSink` directly and `testReportOutcomeSucceededAnswersNotAccepted` goes through `createAgentServer` | vitest |
| CLI ops | C15 | Requests over a real Unix socket as in `test/tier1/cli-start-continuous.test.ts` | vitest |
| Watchdog | C5, C6, C8 | `fetchImpl` doubles for probes; `vi.fn` doubles for `github`, `sessionMgr`, `sessionFiles` and `now` | vitest |
| Runner | C11, C14 | Existing `createContinuousRunner` test setup with stubbed GitHub and session manager | vitest |

All tests are Tier 1: no network, no real tokens, no real agent. Commands: `npm run typecheck` and `npm test`, which also runs the existing Tier 2 suite that must keep passing. Test files live in `test/tier1/`. Time is controlled with injected `now` functions and `vi.useFakeTimers()`. The reference scenario is checked by the combination of `testRunnerSkipsHeldItemAndListsSkipList`, `testBlockedEndContinuesWithoutNoProgressCheck` and `testUnholdReleasesNamedItem`; it adds no end-to-end test.

## Requirements Traceability

| Requirement | Components | Properties |
|---|---|---|
| 1 | C1, C2, C3, C4, C10 | 1 |
| 2 | C5, C6, C7 | 2 |
| 3 | C8 | 3 |
| 4 | C9, C10, C11, C12 | 4 |
| 5 | C1, C10, C12, C13, C14, C15 | 5 |
