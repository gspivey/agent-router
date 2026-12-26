# Requirements Document: Continuous mode papercuts W2

> **Amended by T-007 PR-1:** the item meta and selection, hold derivation, unhold, runner and one-shot holds, blocked end in the runner and blocked-hold prune warnings (PRs #273–#282) were reverted before deployment. The blocked status, outcome sink and the other requirements stay.

## Introduction

This specification covers five capabilities of the agent-router daemon, shipped as seventeen pull requests (one ROADMAP item each) in the order of `tasks.md`: a structured `blocked` session outcome wired to `report_outcome` (four pull requests), a check-watchdog fallback when check-runs is forbidden (two pull requests), a check-watchdog nudge when CI never starts, daemon-side ROADMAP item selection (four pull requests: the parser, the item meta and prompt, runner selection and one-shot selection), and held items with the `unhold` command (six pull requests: hold derivation, the `unhold` operation, hold-aware runner picking, blocked-end handling in the runner, one-shot holds and the prune warnings). Operators use them to keep the continuous queue moving when a session cannot finish its item, when GitHub hides check results, and when CI never starts.

Gaps in the code today:

1. **No blocked outcome for sessions.** `report_outcome` is advertised by the MCP server but `createAgentServer` in `src/index.ts` is created without a `reportOutcomeSink`, so a session that cannot finish ends as `completed` and looks like a success. `SessionMeta['status']` has no `blocked` value.
2. **The check watchdog sees only check-runs.** When check-runs returns `403` or `404` the watchdog never learns that CI finished, and `/health` says nothing about it.
3. **A CI that never starts goes unnoticed.** A session waiting on a PR whose CI never started idles until the inactivity timer ends it.
4. **The daemon does not pick the item.** `parseRoadmap` returns tasks with no item id, so neither the continuous runner nor the one-shot cron path tells the agent which ROADMAP item to work on.
5. **A blocked item stops or loops the queue.** There is no held state for a blocked item and no `unhold` command.

Reference scenario (the acceptance case every end-to-end check uses): `agent-router start-continuous --repo my-org/my-repo` starts a run that picks item `151a` and tells the agent "Work on ROADMAP item 151a."; the session ends `blocked` with `blocked.item` `151a`; the run moves on to item `151b` and lists `151a` in the prompt as held; the operator runs `agent-router unhold --repo my-org/my-repo --item 151a`, which sets `blocked.released_at`, so a later run may pick `151a` again.

Verified against `agent-router` at `3ca37db`.

### Product decisions, binding on this spec

1. **Prerequisites 151a and 151b are merged.** See Q1. The retry-after-timeout runner, `notify`, `getConfig` and the `start-continuous` command exist at `3ca37db`.
2. **The `Reason` column ships with the blocked outcome.** See Q2. Its text is `blocked.reason_code` for a blocked session, else `termination_reason`, else `-`.
3. **`options[]` holds choices; `needs` holds the category.** See Q3. `blocked.options` is a list of short choice strings the person picks between, and `blocked.needs` is an optional `BlockedNeeds` value (`credential`, `decision`, `access`, `other`) naming the kind of help needed. `reason_code` is a field of the `blocked` object.
4. **Blocked ends use the runner's own failure cap.** See Q4. They add to the run's `consecutive_failures` and stop at the existing `REPEATED_FAILURE_LIMIT`; the task-database circuit breaker is not touched.
5. **`unhold` ships in this wave and does not restart a run.** See Q5. A run stopped by `all_held`, `run_held` or `repeat_blocked` stays stopped until something starts it again: the operator runs `agent-router start-continuous`, or the next cron fire does, because a `blocked` newest session is clean for the cron guard (criterion 1.7) and the fire calls `startRun`, which re-reads the holds from disk and may stop the run at once.
6. **The blocked notification follows the existing event filter.** See Q6. `sendSessionEndNotification` sends it when `notifyOnSessionEnd.events` lists `blocked`, as for every other termination reason.
7. **ROADMAP items already use the `### <id>.` heading format.** See Q7. Item ids such as `151a` and `152` exist today.
8. **`released_at` is Unix seconds.** See Q8. Every other timestamp in `meta.json` is Unix seconds.
9. **The blocked-outcome pull requests stop the run on a blocked end; the runner blocked-end pull request replaces that.** Criterion 1.11 is the behaviour until the runner blocked-end pull request lands. Criteria 5.4 to 5.8 replace it there, and no runtime toggle exists.

## Glossary

- **ContinuousRunner**: The daemon component in `src/continuous-runner.ts` that starts the next session after each merged one.
- **CheckWatchdog**: The poller in `src/check-watchdog.ts` that nudges sessions when CI on a registered PR finishes.
- **Head SHA**: The head commit of a registered PR, as returned by `getPullState`.
- **Blocked session**: A session whose `meta.json` has `status` `blocked` and a `blocked` object.
- **Item id**: Digits with an optional lowercase letter, such as `152` or `151a`, read from a `### <id>.` heading of `ROADMAP.md`.
- **Held item**: An item whose newest session (naming it in `meta.item` or `blocked.item`) ended `blocked` with `blocked.item` equal to it and an unset `blocked.released_at`; a blocked session whose report had no item is a run-wide hold, not a held item.
- **Run-wide hold**: A blocked session with no `blocked.item` and an unset `blocked.released_at`; it holds every item of its repo.
- **Skip list**: The held item ids named in the agent prompt after `Held items (skip these):`.
- **Degraded repo**: A repo whose latest check-runs request returned `403` or `404`; it stops being degraded when a check-runs request returns `200`, or when the latest poll found no open registered PR of the repo. A status other than `200`, `403` or `404` leaves it unchanged.
- **Blind repo**: A degraded repo whose fallback signal is unknown. "Unknown" and "blind" are defined once, in design C6 (`resolveCiSignal`); no other place restates the rule.
- **MetaJSON**: The `meta.json` file in each session directory, written atomically.

## Constants

| Name | Value | Meaning |
|---|---|---|
| `BLOCKED_STATUS` | `'blocked'` | The new session `status` value and the new `termination_reason` value for a blocked session. |
| `CI_DEGRADED_LOG_INTERVAL_MS` | `3600000` | Window of one hour in which the watchdog logs `ci_signal_degraded` no more than once per repo. |
| `CI_START_NUDGE_DELAY_MS` | `900000` | Fifteen minutes that check-runs and the combined commit status must both stay empty before the CI-start nudge. |
| `CI_START_NUDGE_SHA_LENGTH` | `7` | Number of leading characters of the head SHA written in the CI-start nudge. |
| `BLOCKED_OPTIONS_MAX_COUNT` | `10` | Number of entries kept from `blocked.options`. |
| `BLOCKED_OPTION_MAX_LENGTH` | `200` | Number of characters kept from each `blocked.options` entry. |

## Assumptions and Decisions

Each entry records a question asked while writing this spec, the choice taken and where it
came from. `assumption` means nobody answered: the default was taken and must be confirmed
before implementation.

```text
Q1 [assumption] Are prerequisites 151a and 151b already merged and verified working? Chosen (A): Assume 151a and 151b are already merged and working.
Q2 [assumption] Should the `agent-router ls` Reason column ship with the blocked outcome? Chosen (A): Ship it in the blocked-outcome pull request.
Q3 [assumption] How should the `options[]` field in `meta.json` be typed? Chosen (A): An array of short choice strings; the kind of help needed is a separate optional `needs` field typed by the existing `BlockedNeeds` union.
Q4 [assumption] Which failure counter do blocked ends use? Chosen (A): The runner's `consecutive_failures` with the existing `REPEATED_FAILURE_LIMIT`.
Q5 [assumption] Should `unhold` restart a stopped run? Chosen (A): No, `unhold` itself starts nothing; the operator restarts the run with `agent-router start-continuous`, or the next cron fire restarts it.
Q6 [assumption] Where is the session-end notification for a blocked end delivered? Chosen (A): Through the existing notification relay, filtered by `notifyOnSessionEnd.events`.
Q7 [assumption] Does `ROADMAP.md` already use the required `### <id>.` heading format? Chosen (A): Yes, items such as `### 152.` and `### 151a.` exist.
Q8 [assumption] In which unit is `blocked.released_at` stored? Chosen (A): Unix seconds, like `created_at` and `terminal_at`.
Q9 [assumption] The brief allows "an optional letter" after the digits of an item id. Chosen (A): lowercase only (`151a`; `[a-z]`), because every ROADMAP heading in this repository that carries a letter uses a lowercase one (no `### <digits><uppercase>.` heading exists at `3ca37db`); an uppercase suffix such as `151A` is rejected in a report and a `### 151A.` heading is not an item heading, so its tasks have no `item` and are logged at warn level and skipped.
```

## Requirements

### Requirement 1: Blocked session outcome

**User Story:** As an operator, I want a session that cannot finish its item to end `blocked` with a reason, so that it no longer looks like a success and I can see why it stopped.

#### Acceptance Criteria

1. WHEN an agent calls `report_outcome` with `outcome` `blocked` for an active session THE Daemon SHALL end the session with `status` `BLOCKED_STATUS`, `termination_reason` `BLOCKED_STATUS` and the reported `blocked` object in MetaJSON.
2. IF a `blocked` report has no `blocked` argument, a `null` one, no `item`, or an `item` that is `null`, THEN THE Daemon SHALL still end the session `blocked` and store the `blocked` object without an `item` value.
3. IF `blocked` is neither absent, `null` nor an object, or its `options`, when present, are not an array of strings, or its `needs`, when present, is not a `BlockedNeeds` value, or its `item` is neither absent, `null` nor an empty string and is not an item id (digits with an optional lowercase letter; a JSON number is read as its decimal string, so `152` is `"152"`, while `"item 151a"` and `"151A"` are rejected), THEN THE Daemon SHALL reject the report and leave the session active.
4. WHEN `outcome` is anything other than `blocked` (`succeeded`, `failed` or any other string) THE Daemon SHALL answer the tool call `{ ok: false, accepted: false }` and leave the session unchanged.
5. WHEN the `report_outcome` tool schema is listed THE MCP server SHALL declare `item` as a required property of `blocked`.
6. WHEN a session is updated with status `BLOCKED_STATUS` THE SessionFiles SHALL accept it as a terminal status.
7. WHEN the newest terminal session of a repo has status `BLOCKED_STATUS` THE CronGuard SHALL allow the cron re-fire.
8. WHEN `agent-router ls` lists sessions THE CLI SHALL print a `Reason` column holding `blocked.reason_code` for a blocked session, else `termination_reason`, else `-`.
9. WHEN a session ends `blocked` THE Daemon SHALL send the session-end notification when `notifyOnSessionEnd.events` lists `BLOCKED_STATUS`.
10. WHEN an agent cannot finish its ROADMAP item, including the toolchain, authorization, CI-divergence and no-root cases of §8 of `prompts/agent-router.md`, THE session-driver prompt SHALL instruct the agent to call `report_outcome` with `outcome` `blocked`, the item id in `blocked.item`, its question in `blocked.question` and a short code in `blocked.reason_code`.
11. Until pull request 15 lands, WHEN the ContinuousRunner is told a session ended with reason `BLOCKED_STATUS` THE Runner SHALL stop the run with `item_failed`.
12. WHEN a `blocked` report has more than `BLOCKED_OPTIONS_MAX_COUNT` non-empty options or a non-empty option longer than `BLOCKED_OPTION_MAX_LENGTH` characters THE Daemon SHALL drop the empty options first, then store the first `BLOCKED_OPTIONS_MAX_COUNT` of the rest, each cut to `BLOCKED_OPTION_MAX_LENGTH` characters.
13. IF a session is not active THEN THE Daemon SHALL reject a `blocked` report for it and leave its `meta.json` unchanged.
14. WHEN a client subscribes to the event stream of a session with status `BLOCKED_STATUS` THE SSE broker SHALL close the stream after replaying the backlog.
15. WHEN `complete_session` is called for a session that already ended with status `BLOCKED_STATUS` THE Daemon SHALL reject the call and leave its `meta.json` unchanged.
16. WHEN a `blocked` report has no `options`, no `needs`, or neither, THE Daemon SHALL accept it and leave the absent fields out of the stored `blocked` object.
17. IF a `blocked` report has an `item` and the session's `meta.item` is set and differs from the reported `item` THEN THE Daemon SHALL reject the report, leave the session active, and log the rejection with the reason code `item_mismatch`.

### Requirement 2: Check watchdog fallback

**User Story:** As an operator, I want the check watchdog to keep working when GitHub forbids check-runs, so that sessions are still woken when CI finishes.

#### Acceptance Criteria

1. WHEN check-runs for a head SHA returns `403` or `404` THE Watchdog SHALL resolve the results for that SHA from the actions runs API and the combined commit status.
2. WHEN check-runs returns a status other than `200`, `403` or `404` THE Watchdog SHALL treat the signal as unknown, query no fallback and log `ci_signal_unknown` for that repo no more than once per `CI_DEGRADED_LOG_INTERVAL_MS`.
3. WHILE check-runs keeps returning `403` or `404` for a repo THE Watchdog SHALL log `ci_signal_degraded` for that repo no more than once per `CI_DEGRADED_LOG_INTERVAL_MS`.
4. WHEN `GET /health` is requested THE Daemon SHALL list each degraded repo in `degraded_repos`.
5. WHEN `GET /health` is requested THE Daemon SHALL list each blind repo in `blind_repos`.
6. IF check-runs returns `403` or `404` and the fallback signal is unknown (as design C6 defines it), THEN THE Watchdog SHALL use no results and wake no session, and log `ci_signal_unknown` with each `source` that made it unknown, no more than once per repo and source per `CI_DEGRADED_LOG_INTERVAL_MS`.

### Requirement 3: Check watchdog CI-start nudge

**User Story:** As an operator, I want the watchdog to nudge a session whose PR never got CI, so that the session reports `blocked` instead of idling.

#### Acceptance Criteria

1. WHEN check-runs returns `200` with no runs AND the combined commit status returns `200` with no statuses for a head SHA, both for `CI_START_NUDGE_DELAY_MS`, THE Watchdog SHALL inject `CI did not start on <sha>. Call report_outcome with outcome blocked.` into the session once for that head SHA, with `<sha>` the first `CI_START_NUDGE_SHA_LENGTH` characters of the head SHA.
2. WHEN check-runs returns a status other than `200` or returns one or more runs, or the combined commit status returns a status other than `200`, THE Watchdog SHALL restart the empty-duration count for that head SHA and send no CI-start nudge.
3. WHEN the combined commit status returns `200` with one or more statuses THE Watchdog SHALL restart the empty-duration count for that head SHA and send no CI-start nudge.
4. WHEN the combined commit status returns a status other than `200` while the CI-start count is running THE Watchdog SHALL log `ci_signal_unknown` for that repo no more than once per `CI_DEGRADED_LOG_INTERVAL_MS`.

### Requirement 4: ROADMAP item selection

**User Story:** As the daemon, I want to pick the first open ROADMAP item myself, so that every session knows which item to work on.

#### Acceptance Criteria

1. WHEN `parseRoadmap` reads a checkbox task THE Parser SHALL set the task's `item` to the id of the nearest preceding `### <id>.` heading.
2. IF no `### <id>.` heading precedes a checkbox task, or the nearest preceding `###` heading is not a `### <id>.` heading (for example `### Notes`), THEN THE Parser SHALL leave the task's `item` unset.
3. WHEN the ContinuousRunner starts a session THE Runner SHALL pick the first unchecked task that has an `item`, write that item to `meta.item` and contain the line `Work on ROADMAP item <item>.` after the `Repository:` line of the prompt.
4. WHEN a one-shot cron fires for a repo THE Daemon SHALL fetch the ROADMAP, pick the first unchecked task that has an `item` and start the session with `meta.item` and the same prompt line.
5. IF fetching the ROADMAP fails on the one-shot cron path THEN THE Daemon SHALL log the failure and create no session.
6. IF the one-shot cron path finds no open item THEN THE Daemon SHALL log it and create no session.
7. IF fetching the ROADMAP fails in `startRun` THEN THE Runner SHALL throw and create no session.
8. IF `startRun` finds no open item THEN THE Runner SHALL record the run stopped with `queue_empty` and create no session.
9. WHEN a pick skips an unchecked task that has no `item` THE Daemon SHALL log the task's line number and text at warn level.
10. WHEN a session-driver prompt message contains the line `Work on ROADMAP item <item>.` THE session-driver prompt file `prompts/agent-router.md` SHALL tell the agent to implement that item, to skip the ids named after `Held items (skip these):`, and to select the first unchecked entry of `ROADMAP.md` only when the message has no such line.

### Requirement 5: Held items and unhold

**User Story:** As an operator, I want a blocked item held out of the queue until I release it, so that the run continues with other work and the same item does not block repeatedly.

#### Acceptance Criteria

1. WHEN the newest session of a repo that names an item (in `meta.item` or `blocked.item`) ended `BLOCKED_STATUS` with `blocked.item` equal to that item and an unset `blocked.released_at` THE Daemon SHALL treat that item as held; a blocked session whose report named no item holds no item and is a run-wide hold (criterion 5.8).
2. WHILE an item is held THE Daemon SHALL skip it when picking the next item, on both the continuous and the one-shot cron path.
3. WHILE items are held THE Daemon SHALL list their ids in the prompt after `Held items (skip these):`.
4. WHEN a session ends `BLOCKED_STATUS` and the run is not stopped by criterion 5.6, by the stop limit of criterion 5.7 or by a stop that the operator requested (stop reason `operator_request`) (criteria 5.5 and 5.8 are checked at the next pick) THE Runner SHALL start the next item without the no-progress check.
5. WHEN every open item is held THE Runner SHALL stop the run with `all_held`.
6. WHEN a session ends `BLOCKED_STATUS` for an item and the previous session in the same repo naming that item also ended `BLOCKED_STATUS` and was released by `unhold` (its `blocked.released_at` is set) THE Runner SHALL stop the run with `repeat_blocked`, deciding this from the session files on disk and not from run state.
7. WHEN a session ends `BLOCKED_STATUS` and criterion 5.6 does not apply THE Runner SHALL add one to `consecutive_failures` and stop the run with `repeated_failure` once it reaches `REPEATED_FAILURE_LIMIT`.
8. WHEN a repo has a run-wide hold THE Runner SHALL stop the run with `run_held`.
9. WHEN a repo has a run-wide hold THE Daemon SHALL create no session on the one-shot cron path.
10. WHEN `agent-router unhold --repo <owner/name> --item <id>` runs THE Daemon SHALL set `blocked.released_at` to the current Unix time on each unreleased blocked session whose `blocked.item` is that item (a run-wide hold, which has no `blocked.item`, is not released by it).
11. WHEN `agent-router unhold --repo <owner/name>` runs without `--item` THE Daemon SHALL set `blocked.released_at` on every unreleased blocked session of the repo, including a run-wide hold.
12. IF `unhold` names a repo that is not configured THEN THE Daemon SHALL answer `Repo "<repo>" is not configured` and THE CLI SHALL exit `1`.
13. IF `--repo` is not in `owner/name` format THEN THE CLI SHALL print `Error: --repo must be in "owner/name" format, got "<repo>"` and exit `1`.
14. WHEN `unhold` releases holds THE Daemon SHALL leave a stopped run stopped.
15. WHEN the reaper has deleted the session directory of a session whose meta status is `BLOCKED_STATUS` and whose `blocked.released_at` is unset THE Daemon SHALL log `blocked_hold_pruned` at warn level with the session's id and item.
16. IF `--item` is given to `unhold` and is not an item id (digits with an optional lowercase letter) THEN THE CLI SHALL print `Error: --item must be a ROADMAP item id such as 152 or 151a, got "<item>"` and exit `1`, and send no request.
17. WHEN `agent-router prune-sessions` has deleted, outside `--dry-run`, the session directory of a session whose meta status is `BLOCKED_STATUS` and whose `blocked.released_at` is unset THE CLI SHALL write a `blocked_hold_pruned` warning with the session's id and item to stderr.

## Scope

### In scope (this version)

- Blocked session outcome
- Check watchdog fallback
- Check watchdog CI-start nudge
- ROADMAP item selection
- Held items and `unhold`

### Deferred

- Disk preflight, ROADMAP grammar changes, adapters, pacing and usage-limit parking (stated as out of scope in the brief).
- Honest start messages for a run that `startRun` stops at once (`queue_empty`, `all_held`, `run_held`): `handleCronFire` still logs `Continuous run initiated` and `agent-router start-continuous` still prints `Continuous run started for <repo>`; the run list shows the stop reason, so this is log and output text only.

### Out of scope

- Implementation of prerequisites 151a and 151b (merged, see Q1).
- Changes to the SQLite task model in `src/task-types.ts`, which already has `blocked` states.
