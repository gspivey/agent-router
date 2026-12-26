# Requirements Document: Continuous Mode Papercuts W3

> **Amended by T-007 PR-1:** the disk hold of a continuing run and the disk hold at startRun with its ls display (PRs #284, #285) were reverted before deployment; they return with the generic run loop (BACKLOG.md § P2.78). The disk preflight function, the one-shot skip and build-output cleanup stay.

## Introduction

Agent Router runs one agent session per ROADMAP item. Four gaps leave the queue idle or the disk full: nothing checks free disk space before a spawn, finished worktrees keep gigabytes of `target/` and `node_modules/`, `parseRoadmap` accepts any checkbox line as a task, and a usage-limit stop in the agent stream ends the session as a failure. This wave closes them, in this order, as thirteen pull requests: (1) the disk check and its config, (2) the `disk_low` hold of a continuing run, (3) the `disk_low` hold at `startRun` and its `ls` display, (4) the build-output cleanup function, (5) cleanup at the timeout, grace-expiry and subprocess-exit end paths, (6) cleanup at the terminate, shutdown and failed-resume end paths, (7) one strict ROADMAP item grammar, (8) a continuous-run stop on cron pause and a run-state column in `cron list`, (9) the usage-limit parking helpers and timer guards, (10) parking with its wake, (11) the `usage_limit` end of a session when the wake fails, (12) the restart re-arm of a parked session, (13) the cron guard and `ls` for parked sessions. Waves 1 and 2 land first: wave 1 adds the turn-end close timer, and wave 2 adds the `blocked` status, item ids on `RoadmapTask`, held items and the stop reasons `all_held` and `queue_empty` for a run with no open item (this wave changes the held-only case at `startRun` to `queue_empty`; see criteria 3.3 and 3.7).

Gaps in the code today:

1. **No disk preflight.** `startRun` and `_continueRun` create a session without looking at disk space, and the one-shot cron path does the same.
2. **Build outputs are never removed.** `removeSessionWorktree` (`src/session-mgr.ts:704`) removes the worktree manager's worktree, but the clone a session registers under the agent-runs directory keeps its `target/` and `node_modules/` after the session ends; finished clones kept 10 to 22 GiB each and the disk filled.
3. **Any checkbox line is a task.** `parseRoadmap` (`src/roadmap.ts:11`) accepts any `- [ ]` or `* [ ]` line, so a stray checkbox in prose becomes an open item. A paused cron leaves its continuous run running, and `cron list` shows no run state.
4. **A usage limit ends the work.** The agent stream reports `quota/status_update` events, but `startNotificationConsumer` (`src/session-mgr.ts:948`) treats them like any other notification, so the inactivity timer ends a session that is only waiting for its quota to reset.

Reference scenario (the acceptance case the Tier 1 tests use): a continuous run for `acme/api` finds 5 GiB free against `minFreeDiskGb` 20, enters phase `disk_low`, sends one notification and creates no session; after 10 minutes it finds 30 GiB free and starts its session through `_continueRun(repo, { retry: true })`; the session ends `completed`, and `target/` and `node_modules/` under its registered `worktree_path` are removed once the agent process is gone; a later session receives a `quota/status_update` with an exhausted pool, is parked until the reset time, receives "The usage limit has reset. Continue the item." 60 seconds after it, and carries on.

Verified against `agent-router` at `3ca37db`.

### Product decisions, binding on this spec

1. **A symlink escape refuses one directory.** When `isStrictChild` returns `false` for a directory that exists, that directory is not deleted and a security violation is logged; the other directory is still checked. A directory that does not exist is skipped without a log line. See Q2.
2. **The one-shot cron path skips and logs.** When free disk space is below `minFreeDiskGb`, a one-shot cron fire creates no session and logs why. It has no run to hold. See Q5.
3. **The disk check looks at the agent-runs directory.** The directory is `reaper.agentRunsDir` from the config (default `~/agent-runs`, `~` expanded by `validateConfig`); before a spawn there is no session and so no worktree to check. The directory may be a symlink to another disk, so free space is read through `fs.statfsSync` on the path as configured, and the cleanup guard compares against its realpath. See Q6.
4. **A parked session stays `active`.** Its worktree is kept and its timers are suspended; it is not a new status. `agent-router ls` shows `parked` for an `active` session whose `parked_until` is set; a terminal session may keep a stale `parked_until` in its `meta.json` and shows its real status.
5. **The reset prompt is queued, not forced.** It goes through `injectPrompt` with source `router`, so it waits for the turn queue like every other injected prompt. See Q3.

## Glossary

- **ContinuousRunner**: the daemon component in `src/continuous-runner.ts` that starts the next session after each merged one.
- **Held run**: a continuous run whose `phase` is `disk_low`: it has no session and waits for disk space.
- **Agent_Runs_Dir**: `reaper.agentRunsDir` in the config; where agent clones, and so `meta.worktree_path`, live when `useWorkerUid` is off. With `useWorkerUid` on, the clones live under `worktreeBase` instead (Q11).
- **Terminal session**: a session whose `meta.json` status is `completed`, `failed`, `abandoned` or `blocked`.
- **Parked session**: an `active` session whose `meta.json` has `parked_until`, a Unix-seconds time.
- **Quota event**: an ACP notification that is `quota/status_update`, either as its `method` or as the `type` in its `params`, whose payload has `pools[]`, each with `state` and `meters[]`, each meter with `status` and an optional `resetsAt`.
- **Open item**: a task of the ROADMAP that is unchecked, has an item id from its `### <id>.` heading (wave 2) and is not held (wave 2).

## Constants

| Name | Value | Meaning |
|---|---|---|
| `DEFAULT_MIN_FREE_DISK_GB` | `20` | Value of `minFreeDiskGb` when the config omits it; `0` disables the check. |
| `BYTES_PER_GIB` | `1073741824` | Bytes in one gibibyte; `minFreeDiskGb` is in gibibytes. |
| `DISK_RECHECK_INTERVAL_S` | `600` | Seconds between re-checks of a held run. |
| `PARKED_MINUTES_DEFAULT` | `60` | Minutes added to the time a quota event was received when no exceeded meter has a usable `resetsAt`. |
| `PARKED_UNTIL_PADDING_S` | `60` | Seconds after `parked_until` at which the reset prompt is injected. |
| `MAX_TIMER_DELAY_MS` | `2147483647` | Longest delay `setTimeout` accepts; a longer wake delay is split. |
| `PARKED_RESET_PROMPT_TEXT` | `The usage limit has reset. Continue the item.` | Exact text of the reset prompt. |

## Assumptions and Decisions

Each entry records a question asked while writing this spec, the choice taken and where it
came from. `assumption` means nobody answered: the default was taken and must be confirmed
before implementation.

```text
Q1 [assumption] How is a disk hold announced to the operator? Chosen (A): one daemon log warning and one notification through the existing notify relay per hold, because a held run has no session stream.
Q2 [brief] What happens when isStrictChild refuses a build directory? Chosen (A): log a security violation and leave that directory alone.
Q3 [assumption] How is the reset prompt delivered? Chosen (A): injectPrompt with source router, queued behind any running turn.
Q4 [assumption] What happens after a daemon restart to a session whose parked_until is already past? Chosen (A): the wake timer is armed with delay 0, so the reset prompt is injected at once.
Q5 [brief] What does the one-shot cron path do on a low disk? Chosen (A): skip the fire and log it.
Q6 [assumption] What does a failing fs.statfsSync do? Chosen (A): the check counts as failed, so the runner holds and the one-shot path skips, because spawning without knowing the free space is the failure the check exists to prevent; a directory that does not exist yet (ENOENT) is checked through its nearest existing ancestor, which is on the same filesystem, so a fresh machine is not blocked.
Q7 [assumption] What does the continuous runner do when a session ends failed with usage_limit? Chosen (A): the existing rule for a non-retryable end, stop the run with item_failed.
Q8 [assumption] In which format is resetsAt? Chosen (A): an ISO-8601 timestamp string, read with Date.parse; a value that does not parse is ignored with a warning.
Q9 [assumption] Does a usage_limit end break or get skipped in the repeated-failure streak? Chosen (A): it breaks the streak, like a session that did not fail, because the stop was not a defect of the item; the check stays "the newest three terminal sessions are all failed", with usage_limit not counting as failed.
Q10 [brief] Does a start with only held items keep the stop reason all_held although the brief says queue_empty for no open item? Chosen (A): no, for a start; the brief decides it: held items are not open items, so startRun with no open item stops with queue_empty even when every unchecked item is held. This wave changes wave 2's startRun for that one case (task 7.1 lists the file). A continuation keeps wave 2's all_held, and the one-shot cron path is not changed.
Q11 [assumption] What does the cleanup do for a session of a daemon that runs with useWorkerUid, whose clone lives under worktreeBase and not under Agent_Runs_Dir? Chosen (A): nothing is deleted: isStrictChild refuses every directory, and each refusal is logged as a security violation with its path (noisy but safe, and no path outside Agent_Runs_Dir is removed); the disk check and the parking are not affected. Cleaning worktreeBase is deferred.
```

## Requirements

### Requirement 1: Disk preflight

**User Story:** As a continuous-mode operator, I want the daemon to check free disk space before it spawns a session and to hold the run while space is low, so that agents do not fill the disk.

#### Acceptance Criteria

1. WHEN `startRun` is about to create its first session, or `_continueRun` is about to create the next one, and `minFreeDiskGb` is above 0, THE ContinuousRunner SHALL read the free space of Agent_Runs_Dir with `fs.statfsSync` as `bavail` times `bsize`.
2. WHEN the free space is below `minFreeDiskGb` times `BYTES_PER_GIB`, or cannot be read (Requirement 1.10), THE ContinuousRunner SHALL create no session, set the run's phase to `disk_low` and schedule a re-check after `DISK_RECHECK_INTERVAL_S` seconds.
3. WHEN the disk check of a run fails and its previous disk check did not fail, THE Daemon SHALL log one warning with the repo, the free space (or the read error) and the threshold, and send one notification through the notify relay when `notifyOnSessionEnd` is configured; the free space is written in gibibytes rounded down to two decimals.
4. WHEN a re-check timer fires, THE ContinuousRunner SHALL call `_continueRun(repo, { retry: true })`, so that a held run, including one held at `startRun`, does not stop with `no_progress`.
5. WHILE a run is in phase `disk_low`, WHEN `requestStop(repo)` is called, THE ContinuousRunner SHALL clear the re-check timer and stop the run at once with stop reason `operator_request`.
6. WHEN `shutdown()` is called, THE ContinuousRunner SHALL clear the re-check timer of a held run.
7. WHEN a one-shot cron fires and the free space is below `minFreeDiskGb` times `BYTES_PER_GIB` or cannot be read, THE Daemon SHALL log a warning with the repo, the free space (or the read error) and the threshold, create no session and record no last-fired time, using the `minFreeDiskGb` of the current config, so a hot reload applies.
8. WHEN `validateConfig` reads the top-level `minFreeDiskGb`, THE function SHALL set it to the given number, or to `DEFAULT_MIN_FREE_DISK_GB` when it is omitted, and a value of `0` SHALL disable the check.
9. IF `minFreeDiskGb` is not a number at or above 0, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "minFreeDiskGb": must be a number at or above 0`.
10. IF `fs.statfsSync` throws for Agent_Runs_Dir and for every ancestor tried, THEN THE disk check SHALL count as failed with the error message; an `ENOENT` for a directory SHALL make the check read its parent directory instead, up to the filesystem root.
11. WHEN `agent-router ls` renders a continuous run whose phase is `disk_low`, THE CLI SHALL show `disk_low` in the stop-reason column of its line.
12. WHEN a re-check of a held run still finds the disk low, THE Daemon SHALL log an info line and send no further notification.
13. WHEN `_continueRun` creates a session after a disk hold (a hold at `startRun` is also resumed through `_continueRun`), THE Daemon SHALL log the spawn with the field `resumed_from_disk_hold` set to `true`.

### Requirement 2: Build-output cleanup

**User Story:** As an operator, I want the daemon to delete `target/` and `node_modules/` from the clone of a session that has ended, so that finished sessions do not fill the disk.

#### Acceptance Criteria

1. WHEN a session has a terminal status and its agent process has been killed or has exited, THE SessionManager SHALL start the asynchronous deletion of `target/` and `node_modules/` directly under the session's `meta.worktree_path` as the last step of each end path, without awaiting it, so that the end path returns before the deletion has finished.
2. THE end paths SHALL be the grace-period expiry (which also ends a `blocked` session), the inactivity timeout, the session-lifetime timeout, the subprocess exit (including a session whose meta is already terminal, for example one completed or blocked whose agent then exits inside its grace period), `terminateSession`, the daemon shutdown of an idle session, of a busy session and of a busy session that became terminal during the drain, and `abandonOnRestart` (after the client spawned for a failed resume has been killed). Wave 1's turn-end close adds no end path of its own: it ends a session through `completeSession`, which ends at the grace-period expiry, or, for a verified `closed_without_merge` result, through the teardown that wave 1 extracts from the inactivity timeout, which is the inactivity-timeout end path. The `usage_limit` end of a parked session (criteria 4.9 and 4.16) runs that same teardown and so cleans too.
3. WHEN the cleanup runs, THE function `cleanBuildOutputs` SHALL check each existing directory with `isStrictChild` against `fs.realpathSync` of Agent_Runs_Dir.
4. IF a directory does not exist, THEN `cleanBuildOutputs` SHALL skip it without a log line.
5. IF `isStrictChild` returns `false` for an existing directory, THEN `cleanBuildOutputs` SHALL leave that directory in place, log a security violation with its path, and continue with the other directory.
6. IF `isStrictChild` or the deletion throws, THEN `cleanBuildOutputs` SHALL log the error with the path and continue with the other directory.
7. IF the session status is `active` and the caller did not state that the session is ending, or the session has no `worktree_path`, or reading its `meta.json` throws (for example a session directory removed by `prune-sessions`), THEN THE SessionManager SHALL delete nothing, logging a read error instead of letting it escape.
8. THE SessionManager SHALL take Agent_Runs_Dir from a new `agentRunsDir` dependency, and the daemon SHALL pass `config.reaper.agentRunsDir`.
9. IF writing the terminal `meta.json` of an ending session fails (for example with `ENOSPC` on a full disk), THEN THE SessionManager SHALL still run the cleanup, because every end path states that the session is ending.
10. WHILE a removal is in flight for a clone, THE SessionManager SHALL start no second removal for that clone.
11. WHEN the daemon shuts down while a removal is in flight, THE Daemon SHALL not wait for that removal (an abandoned removal is safe because it is idempotent).

### Requirement 3: ROADMAP item grammar and cron pause

**User Story:** As an operator, I want only well-formed ROADMAP lines to count as tasks and a paused cron to stop its continuous run, so that the queue does what the file says.

#### Acceptance Criteria

1. WHEN `parseRoadmap` reads a ROADMAP, splitting it on `\r?\n`, THE Parser SHALL recognise a task only on a line that matches `^- \[( |x|X)\] Complete( · PR: .*)?$`.
2. WHEN `parseRoadmap` is given a logger and the ROADMAP has unchecked checkbox lines that do not match the grammar (indented ones included, and any bullet style: `-`, `*`, `+` or a numbered `1.` or `1)`), THE Parser SHALL log one warning that lists each such line with its line number and text.
3. WHEN `startRun` finds no open item, including the case where every unchecked item is held, THE ContinuousRunner SHALL create no session and stop the run with `queue_empty`.
4. WHEN a cron is paused and its repo has a continuous run with status `running`, THE Daemon SHALL call `requestStop` for that repo.
5. IF the repo has no continuous run, or the run is already stopped, THEN pausing a cron SHALL succeed with no error.
6. WHEN `cron_list` is answered, THE Daemon SHALL include for each entry the state of its repo's continuous run, and `agent-router cron list` SHALL print it in a `RUN` column as `-` when there is no run, `running`, `disk_low`, or `stopped (<stop_reason>)`.
7. WHEN a continuation (`_continueRun`) finds no open item, THE ContinuousRunner SHALL create no session and stop the run with `all_held` when every unchecked item is held, and with `queue_empty` otherwise (wave 2's behaviour, unchanged).

### Requirement 4: Usage-limit parking

**User Story:** As an operator, I want a session that hits a usage limit to wait for the reset instead of ending, so that its work is not lost.

#### Acceptance Criteria

1. WHEN a Quota event arrives for an `active` session that is not parked and one of its pools has `state` `exhausted` with at least one meter whose `status` is `exceeded`, THE Daemon SHALL set `parked_until` in the session's `meta.json`.
2. THE value of `parked_until` SHALL be the latest `resetsAt` among the exceeded meters of exhausted pools, as Unix seconds.
3. IF no exceeded meter has a `resetsAt` that parses, THEN `parked_until` SHALL be the time the event was received plus `PARKED_MINUTES_DEFAULT` minutes, and each `resetsAt` that does not parse SHALL be logged in a warning.
4. WHEN a pool is not `exhausted`, or a meter is not `exceeded`, THE Daemon SHALL park nothing.
5. WHILE a session is parked, THE SessionManager SHALL arm neither the inactivity timer, the session-lifetime timer nor the turn-end close timer of wave 1, and no notification SHALL arm them, so that the session stays `active` with its worktree.
6. WHEN the time reaches `parked_until` plus `PARKED_UNTIL_PADDING_S`, THE SessionManager SHALL inject `PARKED_RESET_PROMPT_TEXT` once with `injectPrompt` and the source `router`, clear `parked_until`, and restart the inactivity timer and a session-lifetime timer of the full configured length.
7. WHEN `resumeSessions()` resumes a session whose `meta.json` has `parked_until`, THE SessionManager SHALL arm neither the inactivity timer nor the session-lifetime timer, and SHALL arm the wake timer for `parked_until` plus `PARKED_UNTIL_PADDING_S`, with a delay of 0 when that time has passed.
8. WHEN `resumeSessions()` resumes a parked session that also has `shutdown_at`, THE SessionManager SHALL not inject the router resume prompt.
9. IF the reset prompt cannot be delivered and the session is still registered, `active` and has not been parked again since the wake, THEN THE SessionManager SHALL end the session `failed` with `termination_reason` `usage_limit`, through the same teardown as the inactivity timeout, and SHALL only log, and change nothing, when the session was ended meanwhile or was parked again while the reset prompt was in flight.
10. WHEN the newest terminal session of a repo ended `failed` with `termination_reason` `usage_limit`, THE CronGuard SHALL allow a cron re-fire.
11. THE function `isRepeatedFailure` SHALL treat a session whose `termination_reason` is `usage_limit` as not failed, so that such a session within the newest three breaks a streak of failures and is not skipped over.
12. WHEN `agent-router ls` lists a session whose status is `active` and whose `meta.json` has a numeric `parked_until`, THE CLI SHALL show `parked` in its status column; a session with any other status shows that status even when a stale `parked_until` remains.
13. WHEN the wake time is further away than `MAX_TIMER_DELAY_MS`, THE SessionManager SHALL arm the wake timer for `MAX_TIMER_DELAY_MS` and re-arm it when it fires before the wake time, so that the reset prompt is never injected early.
14. IF reading the session's `meta.json` shows a status other than `active`, or writing `parked_until` throws (for example a full disk), THEN THE SessionManager SHALL log the cause, park nothing and set no parked state, and the notification consumer SHALL go on with the next notification.
15. IF the wake timer fires for a session that is no longer registered or whose `meta.json` status is not `active` (for example one completed during its grace period), THEN THE SessionManager SHALL clear the wake timer, log it, and inject nothing, re-arm no timer and write nothing.
16. IF writing `parked_until: null` throws when the wake time has come, THEN THE SessionManager SHALL log the cause and end the session `failed` with `termination_reason` `usage_limit`, through the same teardown as the inactivity timeout.
17. WHEN a Quota event arrives for a session while `resumeSessions()` is still loading it, THE notification consumer SHALL park nothing and log the event at info level, so that a replayed event cannot park the session again.
18. IF the reset prompt is rejected or the `parked_until: null` write throws (criteria 4.9 and 4.16) while the daemon is shutting down, THEN THE SessionManager SHALL log it and end nothing, so that the shutdown leaves the session `active` and resumable, as `leaveResumableAtShutdown` does for any other session.

### Requirement 5: Existing behaviour unchanged

**User Story:** As an existing operator, I want a daemon with plenty of disk space and no usage limit to behave as before, so that this wave is safe to deploy.

#### Acceptance Criteria

1. WHEN the free space of Agent_Runs_Dir is at or above `minFreeDiskGb`, THE ContinuousRunner SHALL create its sessions exactly as before this wave.
2. WHEN no Quota event with an exhausted pool arrives, THE SessionManager SHALL arm its timers exactly as before this wave.

## Scope

### In scope (this version)

- The disk preflight with the `disk_low` run phase, its notification, its re-check and its `ls` display.
- Build-output cleanup on every end path.
- The strict ROADMAP grammar, the cron-pause stop and the `cron list` run state.
- Usage-limit parking, wake, restart re-arm and the `usage_limit` end.

### Deferred

- A local model adapter and a pacing gate (wave 4).
- A shared cargo target directory.

### Out of scope

- The wave 2 changes to `_continueRun` and `startRun` (item selection, held items); this wave adds one more gate to the same two call sites and changes one wave 2 behaviour in them: a start whose only unchecked items are held stops with `queue_empty` (criterion 3.3); nothing else of wave 2's selection changes.
- A change to `fs.statfsSync` or to `isStrictChild`.
