# Requirements Document: Continuous mode papercuts W1

## Introduction

This spec defines five small, independent improvements to Agent Router's continuous mode operation. Each item is scoped to fit in a single small pull request and must be built in the stated order. The changes touch session lifecycle management, CLI argument parsing, injected-prompt resend logic, PR check monitoring, and CI-status wording in prompts.

Gaps in the code today:

1. **Turn-end without report.** When an agent session stops after a normal turn end (`stopReason: "end_turn"` or the final agent message with no subsequent prompt), the daemon waits indefinitely or falls back to inactivity timeout. There is no per-session `turnEndCloseMinutes` timer.
2. **No prefix resolution for `--session-id`.** The `prompt` CLI command accepts `--session-id` but does not support short ID prefixes, unlike `tail` and `terminate/kill` which use `resolveSessionPrefix`.
3. **Orphaned injected prompts never retry.** When a router- or webhook-injected prompt receives no real agent event (an agent message, a tool call or other agent activity) within five minutes, it is never retried: the agent holds the prompt but never picks it up, and nothing logs that it got no response. There is no `prompt_resent` stream event and no automatic re-send.
4. **No green-PR bypass for timeout.** Before failing a session for inactivity, the daemon does not inspect registered PR check status. It cannot inject a "PR is green" prompt to bypass failure.
5. **CI check status wording in prompts is wrong.** In `src/prompt.ts`, checks with conclusion `skipped` are described as "failed" (the cause is the two-way verb at `src/prompt.ts:53`, `conclusion === 'success' ? 'passed' : 'failed'`) and `neutral` checks are also described as "failed", instead of "was skipped" and "finished neutral".

Reference scenario (the acceptance case every end-to-end check uses): A webhook-triggered session starts, the agent finishes a turn with `stopReason: "end_turn"` and final message "Task complete", no prompt is injected, and `turnEndCloseMinutes` is `6`. "Task complete" matches neither `TURN_END_WAIT_MESSAGE_REGEX` nor `TURN_END_LIMIT_MESSAGE_REGEX`. After 6 quiet minutes with no further events, the daemon closes the session via `completeSession` with reason `ended_without_report: Task complete`.

Verified against `agent-router` at `3ca37db`.

### Product decisions, binding on this spec

1. **Turn-end close applies to all session types.** All session origins (webhook, cron, manual start) are subject to `turnEndCloseMinutes` timing. Rules out a webhook-only or session-start-only scope. (see Q5)
2. **Agent crashes do not count as turn ends.** A crash follows existing inactivity/max-lifetime timeout paths, not the turn-end-close logic. Only graceful turn ends (stopReason `end_turn` or final agent message without a subsequent injected prompt) start the timer. (see Q1)
3. **Prompt resend is exactly one retry.** When an injected prompt gets no real agent event (an agent message, a tool call or other agent activity) for five minutes, it is resent exactly once with stream event `prompt_resent`, then the probe stops. Rules out N-retry or exponential-backoff patterns. (see Q2)
4. **Green-PR prompt is injected exactly zero or one time per session.** The green-PR check runs only when the `Inactivity_Timer` fires: if every registered PR is green at that moment and no green-PR prompt has been injected for this session yet, the daemon injects once. It never polls check status and never injects a second time for the same session. (see Q3)
5. **Green-PR injection requires no operator confirmation.** The injected prompt instructs the agent to tick the ROADMAP item and merge directly. The daemon does not pause for human approval. (see Q4)

## Glossary

- **Agent_Router**: The TypeScript daemon under specification.
- **Continuous_Mode**: The operational mode in which Agent Router runs persistent agent sessions driven by GitHub events and cron schedules.
- **Full_Session_Id**: A 36-character UUID string (generated with `crypto.randomUUID()`, `src/session-mgr.ts:1149`) that uniquely identifies a session; the CLI resolves session ids from the session directories under `<AGENT_ROUTER_HOME>/sessions` (`bin/agent-router.ts:57-62`), not from a database store.
- **Short_Id_Prefix**: A string of one or more characters extracted from the beginning of a `Full_Session_Id`, used by `resolveSessionPrefix` for session lookup. A prefix of any length of one or more characters is accepted; a prefix matching more than one session is reported as ambiguous.
- **Turn_End**: The condition where an agent finishes processing a prompt, recorded as a `session/prompt` result with `stopReason` equal to `"end_turn"`, or as an agent message that is the last real event in the session stream (usage and quota updates are not real events), with no prompt queued or delivered after it.
- **Inactivity_Timer**: A per-session timer that, when it fires, terminates the session due to no observed activity.
- **Turn_End_Close_Timer** (NEW): A per-session timer that starts on `Turn_End` and closes the session through `completeSession` with reason `ended_without_report` when it fires.
- **Resend_Probe** (NEW): A background monitor on injected prompts from the router or webhook. When no real agent event (an agent message, a tool call or other agent activity, as `classifyNotification` decides) arrives within `PROMPT_RESEND_TIMEOUT_MINUTES`, the probe resends the prompt once with stream event `prompt_resent`, then stops monitoring that prompt.
- **Registered_PR**: A pull request that was registered to the session via `registerPR` during the session's lifetime.
- **PR_Check_Status**: The conclusion of a single CI check run for the registered PR: `success`, `failure`, `skipped`, `neutral`, cancelled, timed out, action required or stale for a completed check; `null` while the check has not completed. Only `success` and `skipped` count as green.
- **Green_PR_State** (NEW): The condition where a `Registered_PR` is open (not closed or merged) and every `PR_Check_Status` for that PR is `success` or `skipped`. A PR with zero `PR_Check_Status` records, or with any `PR_Check_Status` whose conclusion is `null`, is NOT in `Green_PR_State`.
- **Prompts_Module** (`src/prompt.ts`): The pure-function module that composes CI feedback text for agent prompts.

## Constants

| Name | Value | Meaning |
|---|---|---|
| `TURN_END_CLOSE_DEFAULT_MINUTES` | `6` | Default value for `sessionTimeout.turnEndCloseMinutes` in `AgentRouterConfig`. |
| `TURN_END_CLOSE_DISABLED` | `0` | When `sessionTimeout.turnEndCloseMinutes` equals this value, the turn-end-close timer is disabled. |
| `TURN_END_CLOSE_WAIT_MINUTES` | `45` | Extended quiet period when the final agent message matches the `TURN_END_WAIT_MESSAGE_REGEX`. |
| `TURN_END_WAIT_MESSAGE_REGEX` | `/background\|when it finishes\|once it finishes\|still running\|waiting (for\|on)\|will (run\|check\|continue\|resume)\|in progress\|after (it\|the build\|ci)/i` | If this regex matches anywhere in the final agent message text (a plain `.test`, not a full-string match) when the turn-end-close timer is armed, the timer waits 45 minutes instead of `TURN_END_CLOSE_DEFAULT_MINUTES`. |
| `TURN_END_LIMIT_MESSAGE_REGEX` | `/hit your .{0,20}limit\|usage limit\|rate.?limit/i` | If the final agent message matches this regex, the daemon must not close the session via turn-end-close. |
| `TURN_END_CLOSE_MAX_LINE_LENGTH` | `160` | Character length limit of the first non-empty line of the final message when constructing the `ended_without_report` reason string, capped at 160 characters. |
| `TURN_END_GITHUB_ERROR_MAX_RETRIES` | `3` | Number of consecutive fire-time re-arms allowed after `verify` reports `github_error`, before the daemon resumes the session's suspended `Inactivity_Timer` instead of re-arming again. |
| `PROMPT_RESEND_TIMEOUT_MINUTES` | `5` | Time without a real agent event (agent message, tool call or other agent activity) after an injected router or webhook prompt is delivered, before the Resend_Probe triggers once; it is also the length of the second quiet period, which starts when the resend is enqueued. Usage and quota update events are not real events. |
| `GREEN_PR_PROMPT_TEXT` | `"PR checks are green. Tick the ROADMAP item and merge."` | The exact prompt text injected when a session reaches Green_PR_State before the inactivity timer fires. |
| `STREAM_EVENT_PROMPT_RESENT` | `"prompt_resent"` | The stream event type emitted when the Resend_Probe resends an orphaned injected prompt. |
| `STREAM_EVENT_PROMPT_DROPPED` | `"prompt_dropped"` | The stream event type emitted when the Resend_Probe gives up: the resent prompt still received no real agent event for `PROMPT_RESEND_TIMEOUT_MINUTES` (5), the resend was not delivered when that period ended, or the resend `enqueue` rejected. |
| `AGENT_END_REASON_TURN_END` | `"ended_without_report"` | Prefix of the single termination-reason string passed to `completeSession` when a turn-end-close timer fires; the full reason is `<prefix>: <first non-empty line of the final agent message, truncated to `TURN_END_CLOSE_MAX_LINE_LENGTH` (160) characters>`. |

## Assumptions and Decisions

Each entry records a question asked while writing this spec, the choice taken and where it
came from. `assumption` means nobody answered: the default was taken and must be confirmed
before implementation.

```text
Q1 [brief] Does an agent process crash (unexpected exit) count as "ended its turn without reporting"? Chosen (A): No — only count graceful turn ends; crashes follow existing timeout handling.
Q2 [brief] Should the 5-minute retry of unmatched injected prompts stop after N total retries? Chosen (A): Resend exactly once, then stop.
Q3 [assumption] When should the green-PR prompt be injected: once when checks first turn green, or each time the inactivity timer fires? Chosen (A): Inject at most once per session, with `Green_PR_State` evaluated only when the `Inactivity_Timer` fires; no polling of check status at any other time.
Q4 [brief] Should the green-PR injection prompt require operator confirmation before the agent proceeds to merge? Chosen (A): No confirmation — the injected prompt instructs the agent to tick the ROADMAP item and merge directly.
Q5 [assumption] Should the turn-end-close timer also apply to cron-triggered sessions, not just webhook/session-start sessions? Chosen (A): Apply to all session types — cron sessions also need automatic closing.
Q6 [assumption] What counts as the agent responding to a probed prompt? Chosen (A): any real agent event (an agent message, a tool call or other agent activity such as a thought chunk), which is broader than the brief's "no agent message and no tool call", because an agent that is thinking is not hung and a resend would cancel its live turn.
Q7 [brief] The brief asks the close timer to skip a session that "saw a quota status exceeded". Chosen (A): keep the guard, keyed on the `quota/status_update` event that the new `classifyNotification` (task 1.2) recognises (the event wave 3 parks on): a meter whose `status` is `exceeded` arriving after the last agent message blocks arming and cancels an armed timer, and the next agent message clears it (requirement 1.19). The payload shape (`pools[]`, each with `meters[]`, each meter with `status`) is the one wave 3 defines; no code or fixture in this repository carries one at `3ca37db`, so the Tier 1 tests build the notification by hand.
Q8 [assumption] Is the resume prompt that `resumeSessions` sends after a restart probed too? Chosen (A): Yes. The brief covers every injected router prompt, and a resumed session that hangs on reload is the case the probe exists for; the arming callback is passed on that `enqueue` as well.
Q9 [brief] Does a prompt that is only queued behind a busy turn cancel the close timer? Chosen (A): Yes, at enqueue, and no timer is armed while the queue holds a pending prompt (requirement 1.17); the brief says an injected prompt cancels the timer, and a close at minute 6 would otherwise discard a prompt queued behind a hung turn.
```

## Requirements

### Requirement 1: Turn-end close for sessions

**User Story:** As a continuous-mode operator, I want the daemon to automatically close sessions whose agent finished a turn without reporting a follow-up prompt, so that the queue is not blocked by silent sessions.

#### Acceptance Criteria

1. WHEN an agent session records a `Turn_End` (a `session/prompt` result with `stopReason` equal to `"end_turn"`, or an agent message event with no later real event and no subsequently injected prompt) THE `Agent_Router` SHALL start a `Turn_End_Close_Timer` for that session, where the final agent message is every agent message chunk received since the last prompt delivery or tool call, joined in order.
2. IF `sessionTimeout.turnEndCloseMinutes` is unset or equals `TURN_END_CLOSE_DEFAULT_MINUTES` (6) THEN the `Turn_End_Close_Timer` SHALL fire after `TURN_END_CLOSE_DEFAULT_MINUTES` (6) of quiet time (no agent message, no tool call, no other agent activity, no injected prompt); WHEN it is set to any integer `N` greater than 0, the timer fires after `N` minutes of quiet time, where `N` is read from the optional field `SessionTimeoutConfig.turnEndCloseMinutes` (`src/config.ts:11`), validated as an integer greater than or equal to 0 in the `sessionTimeout` parsing block (`src/config.ts:245-280`) only when present, and read as `turnEndCloseMinutes ?? TURN_END_CLOSE_DEFAULT_MINUTES` in `src/session-mgr.ts`, so existing `sessionTimeout` literals still typecheck.
3. IF `sessionTimeout.turnEndCloseMinutes` equals `TURN_END_CLOSE_DISABLED` (0) THEN the daemon SHALL NOT start a `Turn_End_Close_Timer` for that session.
4. WHEN `TURN_END_WAIT_MESSAGE_REGEX` matches anywhere in the final agent message text (a plain `.test` on the message, not a full-string match) at the moment the `Turn_End_Close_Timer` is armed THE timer SHALL be set to fire after `TURN_END_CLOSE_WAIT_MINUTES` (45) minutes from the `Turn_End` moment, not after the default delay and not from the regex match time.
5. IF the final agent message matches `TURN_END_LIMIT_MESSAGE_REGEX` THEN THE `Agent_Router` SHALL NOT start a `Turn_End_Close_Timer` for that session.
6. IF the session has a `Registered_PR` whose PR record is open (not closed or merged) THEN THE `Agent_Router` SHALL NOT start a `Turn_End_Close_Timer` for that session. The daemon decides openness at arm time from the session's `meta.json` `prs` entries (`src/session-files.ts:45`): a `prs` entry without a `merged_at` value counts as open. If reading `meta.json` fails, the daemon logs a warning and does NOT start the timer (the open-PR throw of `completeSession` exists only when `verify` is wired, so the arm-time check is the only protection on the unwired path, and a session whose PR state is unknown is never closed). The daemon keeps a per-session cache of that result: it is filled from `meta.json` the first time it is needed (the first `Turn_End` or agent message chunk of the session, including a session resumed with unmerged `prs` entries), refreshed from `meta.json` at every `Turn_End`, set to open by `registerPR`, and never defaulted to "no open PR" (and `registerPR` also cancels a close timer that is already armed); the re-arm after each later agent message chunk uses the cached result and does not read `meta.json`.
7. WHILE a session is completing (`completionFlag` set or a grace timer present) THE `Agent_Router` SHALL NOT arm a `Turn_End_Close_Timer` or a `Resend_Probe` for it, and `completeSession` SHALL clear any close timer and probe that is armed, so that agent messages during the grace period cannot fire a second `completeSession`.
8. WHILE the `Turn_End_Close_Timer` IS RUNNING, WHEN any agent message, tool call, other agent activity (a thought chunk, a permission request, or any notification that is not a usage or quota update), or a prompt that the turn queue starts sending arrives THE daemon SHALL CANCEL the timer; an agent message then re-arms it with that message as the new final message, and a tool call, other agent activity or delivered prompt restarts it at the next `Turn_End` or agent message; a delivered prompt counts whatever its source, the resume prompt and a resend included, and a prompt that is only enqueued is covered by requirement 1.17; usage and quota update events neither cancel nor re-arm the timer (a quota status `exceeded` is the one exception, requirement 1.19).
9. WHEN the `Turn_End_Close_Timer` FIRES THE `Agent_Router` SHALL call `completeSession` with the single reason string `AGENT_END_REASON_TURN_END` followed by `": "` and the first non-empty line of the final agent message, truncated to `TURN_END_CLOSE_MAX_LINE_LENGTH` (160) characters, or `(empty)` when the final agent message has no non-empty line.
10. WHEN the `Turn_End_Close_Timer` FIRES THE continuous runner SHALL treat the session end like a timeout end by treating reasons that start with `AGENT_END_REASON_TURN_END` as retryable by the check on `RETRYABLE_TERMINATIONS` in `notifySessionEnded` (a prefix match, since the set itself holds exact reasons; retry with backoff, count toward `repeated_failure`).
11. WHILE a `Turn_End_Close_Timer` IS ARMED for a session THE `Agent_Router` SHALL suspend that session's `Inactivity_Timer`, so that the session is not terminated with `timeout_inactivity` before the `Turn_End_Close_Timer` fires or is cancelled; arming the timer SHALL clear an `Inactivity_Timer` that is already pending, because `startNotificationConsumer` resets that timer on the very notification that precedes the turn end.
12. WHEN the `Turn_End_Close_Timer` FIRES AND `verify` reports `prs_still_open` for the session THE `Agent_Router` SHALL cancel the `Turn_End_Close_Timer` and resume the session's suspended `Inactivity_Timer` without closing the session.
13. WHEN the `Turn_End_Close_Timer` FIRES AND `verify` reports `github_error` THE `Agent_Router` SHALL log the error and re-arm the `Turn_End_Close_Timer` for no more than `TURN_END_GITHUB_ERROR_MAX_RETRIES` (3) consecutive retries, never closing the session silently, and resume the session's suspended `Inactivity_Timer` when the retry count reaches the limit.
14. WHEN the `Turn_End_Close_Timer` FIRES THE `Agent_Router` SHALL wrap the `verify` call in `setCompleting(sessionId, true)` (`src/session-mgr.ts:686`) and clear it afterwards, the way the inactivity watchdog does (`src/session-mgr.ts:842`); IF `verify` reports `verified` with `termination_reason` `merged` THEN the handler clears `completing` and calls `handleVerifiedMerged` (`src/session-mgr.ts:1581`), which reaches `completeSession(sessionId, 'merged')` and its grace period, and the handler itself does not call `completeSession`; IF `verify` reports `verified` with `termination_reason` `closed_without_merge` THEN the handler runs the inactivity watchdog's session cleanup directly (registry removal, worktree removal, `onSessionEnd`, `onSessionEnded` and agent kill); and IF `verify` reports `unknown_session` THEN the handler cancels the `Turn_End_Close_Timer`, resumes the suspended `Inactivity_Timer` and takes no further close action for that session.
15. WHEN a session ends by any path (terminate, kill, max lifetime, inactivity, subprocess exit, daemon shutdown or `completeSession`) THE `Agent_Router` SHALL clear that session's `Turn_End_Close_Timer`, and a close timer that fires for a session that is no longer registered SHALL do nothing.
16. WHEN the `Turn_End_Close_Timer` re-arms after a `github_error` THE `Agent_Router` SHALL give the re-armed timer the same duration as the original; the consecutive-retry count SHALL reset when a real agent event cancels the timer or when `verify` returns any other result; the `verify` call SHALL be raced against `verifyDeadlineMs` and a timeout SHALL count as `github_error`; and WHEN no `verify` function is wired THE handler SHALL call `completeSession` directly, which cannot throw `OpenPRsError` on that path (the throw exists only when `verify` is wired), so requirement 1.6 is the only open-PR protection there.
17. WHILE a session's turn queue holds a pending prompt (`turnQueue.pending() > 0`: enqueued, not yet being sent) THE `Agent_Router` SHALL NOT arm a `Turn_End_Close_Timer` for it, neither at a `Turn_End` nor after an agent message chunk, and WHEN a prompt of any source is enqueued while a `Turn_End_Close_Timer` is armed THE daemon SHALL cancel it, because the queued prompt is delivered next and a close in between would discard it; the delivery of that prompt cancels again as in requirement 1.8.
18. IF `completeSession`, called by the `Turn_End_Close_Timer` handler, rejects for any reason (`OpenPRsError` or `GitHub verification failed` from `src/session-mgr.ts:1442-1446`, `No active session found`, or any other error) THEN THE `Agent_Router` SHALL log the error, cancel the `Turn_End_Close_Timer` and resume the session's `Inactivity_Timer`, so that no rejected promise is left unhandled; requirements 1.12 and 1.13 refine the `OpenPRsError` and `GitHub verification failed` cases.
19. IF a quota status update (`quota/status_update`, as the method or as `params.type`) with a meter whose `status` equals `exceeded` arrived after the session's last agent message THEN THE `Agent_Router` SHALL NOT start a `Turn_End_Close_Timer` for that session, and WHEN such an update arrives while a `Turn_End_Close_Timer` is armed THE daemon SHALL cancel it; the next agent message ends the condition.

### Requirement 2: Short session ID prefix resolution for prompt command

**User Story:** As a CLI operator, I want `agent-router prompt --session-id` to accept short ID prefixes, so that I do not have to type the full 36-character session ID.

#### Acceptance Criteria

1. WHEN `bin/agent-router prompt --session-id` receives a value matching one or more characters of a `Full_Session_Id` AND the prefix disambiguates to exactly one session THEN THE CLI SHALL pass that full ID to the daemon's prompt endpoint.
2. WHEN `bin/agent-router prompt --session-id` receives a prefix that matches zero sessions THEN THE CLI SHALL exit with code 1 and print `Error: no session matching prefix "<p>"` on stderr, where `<p>` is the prefix exactly as given.
3. WHEN `bin/agent-router prompt --session-id` receives a prefix that matches two or more sessions THEN THE CLI SHALL exit with code 1 and print `Error: ambiguous prefix "<p>" matches <n> sessions:` on stderr followed by the matching session IDs, one per line.
4. THE `prompt` command SHALL resolve session prefixes through the same `resolveSessionPrefix` function already used by `tail` and `terminate` commands in `bin/agent-router.ts`, calling it before the `sendToDaemon` request in the `prompt` command's inject path.

### Requirement 3: Resend of unmatched injected prompts

**User Story:** As a continuous-mode operator, I want orphaned injected prompts from the router or webhook to be resent exactly once after 5 quiet minutes, so that agents which never picked them up are not permanently lost.

#### Acceptance Criteria

1. WHEN an injected prompt from the router or webhook is delivered to the agent (the turn queue starts sending it, not when it is merely queued) AND no agent message, tool call or other agent activity event appears for that prompt for `PROMPT_RESEND_TIMEOUT_MINUTES` (5) THEN THE `Resend_Probe` SHALL trigger once.
2. WHEN the `Resend_Probe` TRIGGERS THE `Agent_Router` SHALL resend the original prompt to the agent through the turn queue with `PromptSource` `'router'`, so that `prompts.log` and the `prompt_injected` stream entry record the resend as a router prompt (it is a daemon action, whatever the source of the original).
3. WHEN the `Resend_Probe` TRIGGERS THE daemon SHALL write a stream event with type `STREAM_EVENT_PROMPT_RESENT` into the session's `stream.log`.
4. USAGE AND QUOTA UPDATE EVENTS SHALL NOT RESET the `Resend_Probe` timer or count as agent messages or tool calls.
5. AFTER the single resend AND the agent produces no real agent event (message, tool call or other agent activity) for `PROMPT_RESEND_TIMEOUT_MINUTES` (5), counted from the moment the resend is enqueued, or the resend has not been delivered when that period ends, THE `Resend_Probe` SHALL stop monitoring that prompt, resume the session's `Inactivity_Timer`, log a warning with the `sessionId` and `promptId`, and write a stream event of type `prompt_dropped` into the session's `stream.log` with fields `ts`, `source` set to `"router"`, `type` set to `"prompt_dropped"`, and `promptId`, per the `StreamEntry` shape in `src/session-files.ts`.
6. WHEN the agent responds to the resent prompt with a real agent event (an agent message, a tool call or other agent activity) THE `Resend_Probe` SHALL cancel monitoring for that prompt.
7. THE `Resend_Probe` SHALL NOT apply to prompts whose `PromptSource` is `'cli'`, `'cron'`, `'mcp'` or `'web'`; it SHALL apply to every prompt whose `PromptSource` is `'router'` or `'webhook'` (`PromptSource = 'cli' | 'webhook' | 'cron' | 'mcp' | 'web' | 'router'`, `src/session-files.ts:62`), including the resume prompt that `resumeSessions` enqueues directly with `turnQueue.enqueue(ROUTER_RESUME_PROMPT, 'router')` at `src/session-mgr.ts:1732` and so passes its own arming callback for (Q8).
8. IF the resend `turnQueue.enqueue` rejects THEN THE `Resend_Probe` SHALL log a warning with the `sessionId` and `promptId` and write a `prompt_dropped` stream event into the session's `stream.log`, then stop monitoring that prompt and resume the session's `Inactivity_Timer`.
9. WHILE a `Resend_Probe` IS ARMED for a session THE `Agent_Router` SHALL suspend that session's `Inactivity_Timer`, so that `timeout_inactivity` cannot fire before the probe resends when both use their default 5 minutes; arming the probe SHALL clear an `Inactivity_Timer` that is already pending.
10. WHEN a session ends by any path (terminate, kill, max lifetime, inactivity, subprocess exit, daemon shutdown or `completeSession`) THE `Agent_Router` SHALL clear that session's `Resend_Probe` timers, and a probe that fires for a session that is no longer registered SHALL do nothing.

### Requirement 4: Green-PR inactivity bypass

**User Story:** As a continuous-mode operator, I want the daemon to check registered PRs before failing a session for inactivity, and inject a merge prompt when all checks are green, so that ROADMAP items can complete without human intervention.

#### Acceptance Criteria

1. WHEN the `Inactivity_Timer` FOR a session with one or more `Registered_PR` records is ABOUT TO FIRE THE daemon SHALL check whether each registered PR is in `Green_PR_State`, taking its open state and head sha from `getPullState(owner, repo, prNumber)` (`state` and `headSha`) and its check runs from `getCheckRunsForRef(owner, repo, headSha)`; a `null` `headSha` means the PR is not in `Green_PR_State`. A `meta.prs` entry that has `merged_at` is already merged and is skipped; the bypass needs at least one entry without `merged_at`, so a session whose PRs are all merged gets no injection.
2. IF at least one registered PR has no `merged_at` and every such PR is in `Green_PR_State` THEN the daemon SHALL inject `GREEN_PR_PROMPT_TEXT` (`"PR checks are green. Tick the ROADMAP item and merge."`) into the session instead of failing it, and restart the `Inactivity_Timer`. The daemon does not await the injection (`injectPrompt` resolves only at turn end); if the injection promise rejects, the daemon logs a warning, writes no second `prompt_injection_failed` event (the turn queue already wrote one when `sendPrompt` failed, `src/turn-queue.ts:60-67`, and a `Session draining` rejection is only logged), clears the `Inactivity_Timer` it just restarted, and terminates the session with `timeout_inactivity` as if the bypass had not triggered, but only while the session is still registered and the daemon is not shutting down (a rejection caused by `turnQueue.drain()` at shutdown or by an earlier end is logged and nothing else). The injection uses `PromptSource` `'router'`, so the resend probe also watches it.
3. IF any registered PR is NOT in `Green_PR_State` (open but not green) THEN the daemon SHALL allow the `Inactivity_Timer` to fire and terminate the session as it currently does.
4. THE green-PR prompt injection SHALL fire exactly zero or one time per session: the daemon sets the per-session `green_pr_injected` flag in the session's `meta.json` when it injects, checks the flag only when the `Inactivity_Timer` FIRES, and reads the persisted flag after a daemon restart so a resumed session receives no second injection.
5. THE daemon SHALL NOT poll or watch check status at any time other than when the `Inactivity_Timer` FIRES; `Green_PR_State` is evaluated only at fire time.
6. IF the `Inactivity_Timer` FIRES a second time without the agent completing the green-PR prompt THEN the daemon SHALL terminate the session as it currently does (existing timeout failure path).
7. THE green-PR prompt MUST NOT require operator confirmation before the agent proceeds; the injected prompt text directs the agent to tick the ROADMAP item and merge directly.
8. IF the `github` client is missing, or a GitHub call made for the check throws or returns a non-200 response, THEN the daemon SHALL treat that PR as not in `Green_PR_State`, log a warning, and let the `Inactivity_Timer` termination proceed.

### Requirement 5: CI check wording in prompts

**User Story:** As an agent operator, I want CI check conclusions to be described correctly in agent prompts, so that agents do not misinterpret skipped or neutral checks as failures.

#### Acceptance Criteria

1. WHEN `src/prompt.ts` composes the CI feedback section for a check whose conclusion is `"skipped"` THE prompt SHALL describe it as `"was skipped"` and SHALL NOT use the word "failed".
2. WHEN `src/prompt.ts` composes the CI feedback section for a check whose conclusion is `"neutral"` THE prompt SHALL describe it as `"finished neutral"` and SHALL NOT use the word "failed".
3. CHECKS with conclusion `"success"` and `"failure"` SHALL retain their existing descriptions from the current `src/prompt.ts` implementation.
4. THE change SHALL NOT alter any prompt text for checks whose conclusion is `null` (a check that has not completed); such a check renders today as `failed (conclusion: unknown)` via `payload.check_run.conclusion ?? 'unknown'` (`src/prompt.ts:52`), and this requirement freezes that rendering.

## Testability Matrix

Each row maps a requirement to the pass/fail conditions test authors must verify.
High-signal criteria (timers, regexes, fixed strings, exit codes) are listed explicitly.

### T-1: Turn-end close for sessions

| # | Condition | Pass (system behaves) | Fail (system misbehaves) |
|---|-----------|----------------------|--------------------------|
| 1 | Agent records `stopReason: "end_turn"` | `Turn_End_Close_Timer` starts | Timer does not start |
| 2 | `turnEndCloseMinutes` unset, 6, or any integer `N` greater than 0 | Timer fires after 6 min quiet when unset or 6; after `N` min quiet for any other `N` | Fires at the wrong time, ignores `N`, or does not fire |
| 3 | `turnEndCloseMinutes` equals 0 | No timer starts | Timer starts or fires |
| 4 | Final message matches `TURN_END_WAIT_MESSAGE_REGEX` | Timer fires after 45 min from Turn_End | Fires after default 6 min or extends from match time |
| 5 | Final message matches `TURN_END_LIMIT_MESSAGE_REGEX` | No timer starts | Timer starts or fires |
| 6 | Session has open `Registered_PR`, including a resumed session whose first event is an agent message chunk, or `meta.json` cannot be read | No timer starts | Timer starts or fires |
| 7 | Session completing (grace period running) and an agent message arrives | No close timer or probe is armed; `completeSession` cleared any armed one | Timer fires inside the grace period and calls `completeSession` a second time |
| 8 | Any agent message, tool call, other agent activity, or a prompt the turn queue starts sending (any source) arrives during timer | Timer cancels; an agent message re-arms it with that message as the new final message, other events restart it at the next Turn_End; usage/quota updates neither cancel nor re-arm it (a quota `exceeded` status cancels it); an enqueued prompt cancels it too (row 17) | Timer fires early, or never fires because a usage update after the final message cancelled it |
| 9 | Timer fires | `completeSession` called with single reason `ended_without_report: <first non-empty line truncated to 160 chars>`, or detail `(empty)` when the final message has no non-empty line | Wrong reason, wrong detail, or detail not truncated |
| 10 | Timer fires | Continuous runner treats as timeout end (retry with backoff, counts toward `repeated_failure`) | Different termination handling |
| 11 | Close timer armed, `inactivityMinutes: 5`, `turnEndCloseMinutes: 6` | Inactivity timer suspended; close timer fires at 6 min; no `timeout_inactivity` at 5 min | `timeout_inactivity` fires first |
| 12 | Timer fires, `verify` reports `prs_still_open` | Close timer cancelled, `Inactivity_Timer` resumed, session not closed | Session closed, or inactivity timer stays suspended forever |
| 13 | Timer fires, `verify` reports `github_error` | Error logged, timer re-armed up to `TURN_END_GITHUB_ERROR_MAX_RETRIES` (3) times, then `Inactivity_Timer` resumed | Session closed silently, error ignored, or timer re-armed forever |
| 14 | Timer fires, `verify` reports `verified` or `unknown_session` | `verified` + `merged`: the handler clears `completing` and calls `handleVerifiedMerged`, which reaches `completeSession(sessionId, 'merged')` and its grace period (the handler makes no direct `completeSession` call), after which the session leaves the registry and `onSessionEnded` fires; `verified` + `closed_without_merge`: the watchdog's cleanup runs directly, no `merged` entry is written; `unknown_session`: close timer cancelled, no further close action | `completeSession` called directly by the handler on `verified`, a `merged` stream entry for a closed PR, or close action taken for `unknown_session` |
| 15 | Session ends another way (kill, terminate, max lifetime, subprocess exit, shutdown, `completeSession`) while the close timer is armed | Close timer cleared; nothing fires later | A timer fires for a removed session and throws, or keeps the daemon alive at shutdown |
| 16 | `github_error` retries | Re-armed timer has the original duration; count resets on a real event or another result; `verify` raced against `verifyDeadlineMs`; no `verify` wired: `completeSession` called directly | Retry count never resets, `verify` hangs the handler, or an unwired `verify` crashes the handler |
| 17 | A prompt is enqueued while the timer is armed, or a `Turn_End` or agent message arrives while the queue holds a pending prompt (a hung turn, then a webhook prompt queued at minute 2) | Armed timer cancelled at enqueue; no timer armed from either path while `pending() > 0`; delivery cancels again; the session is not closed at minute 6 | Session closed with `ended_without_report` while the prompt waits in the queue |
| 18 | `completeSession` rejects when the timer fires (GitHub outage, open PR, session gone) | Error logged, close timer cancelled, `Inactivity_Timer` resumed, no unhandled rejection | Unhandled promise rejection, or the inactivity timer stays suspended |
| 19 | A `quota/status_update` with an `exceeded` meter arrives after the last agent message | No close timer starts, an armed one is cancelled; the next agent message ends the condition | Session closed while its quota is exhausted |

### T-2: Short session ID prefix resolution

| # | Condition | Pass (system behaves) | Fail (system misbehaves) |
|---|-----------|----------------------|--------------------------|
| 1 | `--session-id` prefix of any length (including 1-3 chars) matching exactly one session | Full ID passed to daemon | Wrong ID or error |
| 2 | `--session-id` prefix matching zero sessions | Exit code 1, stderr `Error: no session matching prefix "<p>"` | Different exit code, message, or no error |
| 3 | `--session-id` prefix matching 2+ sessions | Exit code 1, stderr `Error: ambiguous prefix "<p>" matches <n> sessions:` followed by all matching IDs one per line | Different behavior |
| 4 | Prefix resolution requested | Uses existing `resolveSessionPrefix` from `bin/agent-router.ts`, called before `sendToDaemon` | Custom implementation or fallback |

### T-3: Resend of unmatched injected prompts

| # | Condition | Pass (system behaves) | Fail (system misbehaves) |
|---|-----------|----------------------|--------------------------|
| 1 | Injected prompt, no real agent event (message, tool call or other agent activity) for 5 min | `Resend_Probe` triggers once | No trigger or multiple triggers |
| 2 | Resend probe triggers | Prompt resent to agent with source `router` | Prompt not resent, or resent with another source |
| 3 | Resend probe triggers | Stream event `prompt_resent` written to `stream.log` | Event not written or wrong type |
| 4 | Usage/quota update event arrives | Resend timer NOT reset | Timer resets on usage event |
| 5 | After resend, no agent response for 5 min | Warning logged with `sessionId` and `promptId`, `prompt_dropped` stream event written to `stream.log`, probe stops monitoring | Probe continues monitoring, or the drop is silent (no log, no event) |
| 6 | Agent responds to resent prompt with a real agent event | Probe cancels monitoring for that prompt | Probe continues |
| 7 | Prompt with source `cli`, `cron`, `mcp` or `web` | Probe does NOT apply | Probe applies to it |
| 8 | Resend `turnQueue.enqueue` rejects | Warning logged with `sessionId` and `promptId`, `prompt_dropped` stream event written, probe stops monitoring | Probe keeps monitoring a prompt that was never delivered |
| 9 | Probe armed, `inactivityMinutes: 5`, probe timeout 5 min | `Inactivity_Timer` suspended; `prompt_resent` written before any `timeout_inactivity` | `timeout_inactivity` fires first or alongside the probe |
| 10 | Prompt waits behind a busy turn queue | Probe not armed until the queue delivers it; the in-flight turn is not cancelled | Probe cancels another prompt's turn |
| 11 | Session ends another way while the probe is armed | Probe timers cleared; nothing fires later | A probe fires for a removed session and throws |
| 12 | Hung turn ignores `session/cancel`; resend never delivered | Second quiet period (counted from the resend enqueue) ends: `prompt_dropped` written, inactivity timer resumed | Probe and the suspended inactivity timer wait until max lifetime |
| 13 | Resume prompt delivered after a restart with a shutdown mark | Probe armed at its delivery, like any `router` prompt | Resume prompt never probed |

### T-4: Green-PR inactivity bypass

| # | Condition | Pass (system behaves) | Fail (system misbehaves) |
|---|-----------|----------------------|--------------------------|
| 1 | Inactivity timer about to fire, PRs exist | Checks registered PR status | No status check |
| 2 | All PRs without `merged_at` in `Green_PR_State`, and at least one such PR | `GREEN_PR_PROMPT_TEXT` injected, timer restarted | Session failed or prompt not injected |
| 3 | Any PR without `merged_at` not in `Green_PR_State`, or every PR already has `merged_at` | Inactivity timer fires on schedule | Green prompt injected or timer suppressed |
| 4 | Green-PR prompt injected | Fires exactly zero or one time per session (`green_pr_injected` flag persisted in `meta.json`, survives a daemon restart) | Repeated injections, or a second injection after restart and resume |
| 5 | Second `Inactivity_Timer` fire, `green_pr_injected` flag already set | No second injection | Second injection fires |
| 6 | Second inactivity fire, agent did not complete green prompt | Session terminates with existing timeout behavior | Green prompt injected again |
| 7 | Green-PR prompt injected | No operator confirmation required | Prompt blocked awaiting confirmation |
| 8 | `github` client missing, or the GitHub call throws or returns non-200, at fire time | Treated as not green: warning logged, inactivity termination proceeds as usual | No warning logged, or a bypass injection is attempted anyway |
| 9 | `GREEN_PR_PROMPT_TEXT` injection rejects after `sendPrompt` failed | Warning logged, exactly one `prompt_injection_failed` stream event (the turn queue's), session terminated with `timeout_inactivity` | Daemon awaits the injection, or the session hangs without termination |

### T-5: CI check wording in prompts

| # | Condition | Pass (system behaves) | Fail (system misbehaves) |
|---|-----------|----------------------|--------------------------|
| 1 | Check conclusion = `"skipped"` | Text says `"was skipped"`, no "failed" | Text says "failed" or missing "was skipped" |
| 2 | Check conclusion = `"neutral"` | Text says `"finished neutral"`, no "failed" | Text says "failed" or missing "finished neutral" |
| 3 | Check conclusion = `"success"` or `"failure"` | Existing descriptions retained | Descriptions changed |
| 4 | Check conclusion is `null` (check not completed) | Prompt text unchanged: `failed (conclusion: unknown)` | Prompt text altered |

### In scope (this version)

- Turn-end-close timer for all session types.
- Short ID prefix resolution for `--session-id` in the `prompt` CLI command.
- Resend probe for unmatched router and webhook injected prompts.
- Green-PR inactivity bypass with single injection.
- CI check conclusion wording corrections in `src/prompt.ts`.

### Deferred

- Retry-after-timeout end (items 151a, 151b): prerequisites queued separately.
- `notify` endpoint: queued separately as a prerequisite.
- `trigger` endpoint: queued separately as a prerequisite.

### Out of scope

- Blocked outcome handling: not requested by the brief.
- Check watchdog: not requested by the brief.
- Item selection logic: not requested by the brief.
- Disk management: not requested by the brief.
- Grammar fixes unrelated to check wording: not requested by the brief.
- Adapter changes: not requested by the brief.
- Pacing controls: not requested by the brief.
