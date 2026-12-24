# Design Document: Continuous mode papercuts W1

## Overview

This design specifies the integration of five continuous-mode improvements into the existing Agent Router codebase. The changes touch CLI argument parsing, session lifecycle timers, injected-prompt monitoring, PR-status checks, and prompt text formatting. All changes are additive; no existing behavior is removed or broken. The work is organized into three layers: CLI resolution (`bin/agent-router.ts`), session lifecycle management (`src/session-mgr.ts`), and prompt composition (`src/prompt.ts`). All new timer and probe logic is co-located in `session-mgr.ts` to share the same session state object and avoid race conditions between overlapping timers.

The change is split into 3 layers:

1. **CLI Prefix Resolution** (`bin/agent-router.ts`): `cmdPrompt` is extended to resolve `--session-id` prefixes using the existing `resolveSessionPrefix` function, matching `tail` and `terminate`.
2. **Session Lifecycle Management** (`src/session-mgr.ts`): Three new per-session monitors (`Turn_End_Close_Timer`, `Resend_Probe`, `Green_PR_Bypass`) are added and integrated into the existing inactivity and max-lifetime flow.
3. **Prompt Composition** (`src/prompt.ts`): The check-run wording in `composeCheckRunPrompt` is updated to describe `skipped` and `neutral` checks correctly.

### Key Design Decisions

- **Timer co-location in `session-mgr.ts`**: Both the existing `Inactivity_Timer` and the new `Turn_End_Close_Timer` are managed in the same session handle object to prevent race conditions when both fire. *Rejected:* distributing timers across `continuous-runner.ts` and `session-mgr.ts`, because coordinating cancellation across two owners introduces unnecessary complexity and a single owner simplifies the timer lifecycle.
- **`Resend_Probe` ownership**: The probe is owned by `session-mgr.ts` rather than `continuous-runner.ts` because the probe must inspect the exact boundary between agent messages, tool calls, and usage/quota updates, which are already tracked per session in `session-mgr.ts`. *Rejected:* handling it in `continuous-runner.ts`, because that component only sees high-level queue events and cannot distinguish usage updates from real agent activity.
- **Green-PR injection timing**: The green-PR check runs only when `Inactivity_Timer` is about to fire, not on every check run, to avoid excessive GitHub API calls. *Rejected:* polling check status continuously, because it would waste API quota and introduce unnecessary load.
- **Reuse of `completeSession`**: Turn-end close reuses the existing `completeSession` function with a new `ended_without_report` reason. *Rejected:* adding a new `closeTurnEndedSession` function, to keep the public API surface minimal and consistent with existing session termination paths.

| Component | Requirements | Files |
|---|---|---|
| C1 `TurnEndCloseTimerState` | 1 | `src/session-mgr.ts`, `src/acp.ts`, `src/turn-queue.ts`, `src/config.ts`, `src/session-files.ts`, `src/continuous-runner.ts` (existing) |
| C2 Prompt prefix resolution | 2 | `bin/agent-router.ts` (existing) |
| C3 Resend probe | 3 | `src/session-mgr.ts`, `src/turn-queue.ts` (existing) |
| C4 Green-PR bypass | 4 | `src/session-mgr.ts`, `src/session-files.ts` (existing) |
| C5 CI check wording | 5 | `src/prompt.ts` (existing) |

*Order and independence:* The work lands as fifteen pull requests, in the order C1 (detection inputs: stop reason hook, classifier, config) → C1 (arm, cancel, schedule, queue hooks) → C1 (inactivity suspension, cleanup, completion guard) → C1 (arm-time guards) → C1 (fire) → C1 (fire-time handling a: `verified`, `unknown_session`, unwired `verify`) → C1 (fire-time handling b: `prs_still_open`, `github_error`, throws) → C1 (runner, scenario, property) → C2 → C3 (hook, arming, inactivity suspension) → C3 (cleanup on every end path, completion and registry guards) → C3 (firing, dropping, filtering) → C4 (green-state evaluation, persisted flag) → C4 (wiring into the inactivity watchdog) → C5. The guards land before the firing so that no intermediate build can close a session the guards would have spared (a `turnEndCloseMinutes` of 0, a limit message, a quota `exceeded` status, an open PR). C2 and C5 are independent of the `src/session-mgr.ts` changes; C1, C3, and C4 all modify `src/session-mgr.ts`, but C3 calls `classifyNotification` from the first C1 pull request and shares the inactivity suspension with the third, so it follows both; C4 works without C3 (its injection simply goes through `injectPrompt`), but when C3 is present the resend probe also watches the green-PR prompt (Requirement 4.2), so C4 follows C3. The timer and probe transitions are listed once in "Timer and probe state machine" below.

Data flow for the reference scenario:
`Agent` sends `stopReason: "end_turn"` with message "Task complete" -> `session-mgr.ts` starts `Turn_End_Close_Timer` (6 min; "Task complete" matches neither `TURN_END_WAIT_MESSAGE_REGEX` nor `TURN_END_LIMIT_MESSAGE_REGEX`) -> 6 min quiet -> `Turn_End_Close_Timer` fires -> `completeSession(reason: "ended_without_report: Task complete")` -> `continuous-runner.ts` retries with backoff.

### Assumptions about existing code

- **A1**: `src/prompt.ts` exports the pure function `composeCheckRunPrompt(payload: CheckRunPayload): string` (line 49), which renders the line `Check run "<name>" <verb> (conclusion: <conclusion>).` using `const verb = conclusion === 'success' ? 'passed' : 'failed'` (line 53), so `skipped` and `neutral` conclusions are currently rendered as "failed". (Task 15.1 checks it)
- **A2**: `src/github.ts` exports `createGitHubClient` (line 162) returning a `GitHubClient` whose `getCheckRunsForRef(owner: string, repo: string, ref: string): Promise<CheckRunSummary[]>` (interface line 51) returns each check run with `status` and `conclusion: string | null` (`CheckRunSummary`, line 36). There is no `checkPrCheckStatus` in `src/session-mgr.ts`. `GitHubClient` also exports `getPullState(owner: string, repo: string, prNumber: number): Promise<PullState>` (`src/github.ts:44`), where `PullState` has `state: 'open' | 'closed'`, `merged: boolean` and `headSha: string | null` (`src/github.ts:20-28`). A `meta.prs` entry holds only `repo` (`owner/name`), `pr_number`, `registered_at` and `merged_at?` (`src/session-files.ts:45`): no open state and no head sha. (Task 13.2 checks it)
- **A3**: `src/session-mgr.ts` does not track injected prompt ids: `injectPrompt(sessionId: string, prompt: string, source: PromptSource): Promise<void>` (`src/session-mgr.ts:1316`, interface line 308) enqueues the prompt via `turnQueue.enqueue` (line 1323) and returns nothing, so the resend probe must key its state by session and generate its own probe id when armed. (Task 10.1 checks it)
- **A4**: no code in this repository carries a quota status at `3ca37db`: `grep` finds no quota status field in `src/` or `test/`, and the only agent notifications seen are `session/update`, `session/notification` (`mcp_call`, `tool_result`, `tool_call_update`), `session/request_permission` (`src/acp.ts:188`, pushed at `src/acp.ts:274`) and `_kiro.dev/*` (`src/ui/logic.ts:463`); `_kiro.dev/metadata` is read only for context percent and turn duration (`formatMetadataPill`, `src/ui/logic.ts:671`). The brief's quota guard (no turn-end close after a quota status `exceeded`) is nevertheless kept (requirements Q7, 1.19): it keys on the `quota/status_update` event that `classifyNotification` recognises and wave 3 parks on, and reads the payload shape that wave 3 defines (`pools[]`, each with `meters[]`, each meter with `status`); because no sample exists in this repository the tests build the notification by hand. (Task 1.2 checks it)

## Architecture

```mermaid
graph TD
  CLI["bin/agent-router.ts"] -->|resolveSessionPrefix| RESOLVER["C2 PromptCmdPrefixResolver"]
  ContinuousRunner["src/continuous-runner.ts"] -->|loops, calls| SessionMgr["src/session-mgr.ts"]
  SessionMgr -->|manages| C1["C1 TurnEndCloseTimer"]
  SessionMgr -->|monitors| C3["C3 ResendProbe"]
  SessionMgr -->|checks before fire| C4["C4 GreenPRBypass"]
  SessionMgr -->|uses| Prompt["src/prompt.ts"]
  Prompt --> C5["C5 CiCheckWordingUpdater"]
  ContinuousRunner -->|calls| SessionMgr
```

**Responsibility lines:**
- `CLI` (C2): resolves short prefixes to full IDs before sending to the daemon.
- `ContinuousRunner`: orchestrates the retry loop, delegates lifecycle to `SessionMgr`.
- `SessionMgr` (C1, C3, C4): owns per-session timers, monitors events, checks PR status, and calls `completeSession`.
- `Prompt` (C5): composes human-readable CI feedback strings.

## Components and Interfaces

### C1. TurnEndCloseTimer (Requirements: 1)

Lives in `src/session-mgr.ts` (existing).

Adds a per-session `Turn_End_Close_Timer` that starts on `Turn_End` and calls `completeSession` when it fires. Handles regex matching for `TURN_END_WAIT_MESSAGE_REGEX` and `TURN_END_LIMIT_MESSAGE_REGEX`, respects `sessionTimeout.turnEndCloseMinutes` configuration, and cancels on any new agent message, tool call, other agent activity, or prompt that the turn queue starts sending (usage and quota updates neither cancel nor re-arm the timer, except a quota status `exceeded`, which cancels it; an enqueued prompt cancels it too and blocks arming until the queue has delivered it). Integrates with `completeSession` using the single reason string `AGENT_END_REASON_TURN_END` (`ended_without_report`) followed by `": "` and the first non-empty line of the final agent message, truncated to `TURN_END_CLOSE_MAX_LINE_LENGTH` (160) characters. The `termination_reason` union in `src/session-files.ts` gains the template-literal member `` `ended_without_report: ${string}` ``. The cast at `src/session-mgr.ts:1472` stays, because `completeSession(reason: string)` still has to narrow a `string` to the union.

Hook points:

- Turn_End detection reads the `stopReason` of every `session/prompt` response through a new optional hook on the ACP client, not through a changed return type. `ACPClient` (`src/acp.ts:31-42`) gains the optional member `onTurnEnd?(handler: (stopReason: string | undefined) => void): void`; `spawnACPClient` and `createACPClientFromStreams` implement it and call every registered handler when a `session/prompt` response arrives. `sendPrompt` (`src/acp.ts:349`) keeps its `Promise<void>` return type and so does `TurnQueue.enqueue`, and because the member is optional no existing `ACPClient` fake needs a change (the fakes that build a full `ACPClient` literal, such as the one in `test/tier1/adapter-map.test.ts`, still compile). Today the first prompt of a session is the exception: `newSessionWithPrompt` (`src/acp.ts:309`) registers its pending entry with a no-op resolve (`src/acp.ts:328-331`), so the response of the session's first `session/prompt` — the reference scenario's turn — is discarded and no `stopReason` is ever produced, and `newSessionWithPrompt` returns at `session/new`, long before the turn ends. Task 1.1 replaces that no-op with a resolve that calls the handlers. `createSession` (`src/session-mgr.ts:1223`) and `resumeSessions` (`src/session-mgr.ts:1683`) register one handler per spawned client (`acp.onTurnEnd?.(...)`); `injectPrompt` spawns no client and registers nothing, so handlers cannot pile up; a handler call with `stopReason` `"end_turn"` is a `Turn_End` and arms the timer from the accumulated final message; any other `stopReason` is not a `Turn_End`.
- The final agent message is the join, in order, of every `agent_message_chunk` text received since the last prompt delivery or the last tool call: streaming agents split one message across many chunks, so matching `TURN_END_WAIT_MESSAGE_REGEX` / `TURN_END_LIMIT_MESSAGE_REGEX` and building the reason on the last chunk alone would read "complete" instead of "Task complete". `startNotificationConsumer` (`src/session-mgr.ts:948`) appends each chunk to `TurnEndCloseTimerState.finalMessage` and clears it at a tool call or an injected prompt. That consumer already resets the inactivity timer on every notification; the `Turn_End_Close_Timer` is also armed from this path after each agent message (see the table), so a turn that ends with an agent message and no `session/prompt` `stopReason` still arms the timer.
- Notification types that carry usage or quota updates are not real events: they do not count as agent messages or tool calls for Turn_End detection or the resend probe. One quota update matters to the close timer: the quota guard (requirements Q7, 1.19). `classifyNotification` marks a `quota/status_update` whose payload has a meter with `status` `exceeded` as `quotaExceeded`; `startNotificationConsumer` then sets a per-session `quotaExceeded` flag and cancels an armed close timer, and the next agent message clears the flag; arming is skipped while the flag is set, so the session is never closed on a turn end that followed an exhausted quota.
- Where a prompt cancels the close timer: not in `startNotificationConsumer`, which sees only agent notifications (prompts never pass through the notification iterator), but in the turn queue, which every prompt passes through (`injectPrompt` at `src/session-mgr.ts:1323`, the resume prompt at `src/session-mgr.ts:1732`, a resend and the green-PR prompt). `createTurnQueue` (`src/turn-queue.ts:13`) gains two optional parameters after its existing four: a fifth, `onDeliver?: (source: PromptSource) => void`, called immediately before `acp.sendPrompt(prompt)` for every prompt, and a sixth, `onEnqueue?: (source: PromptSource) => void`, called inside `enqueue` right after the pending count is incremented, so `pending()` already includes the new prompt when it runs. `createSession` and `resumeSessions` pass callbacks that call `cancelTurnEndCloseTimer(sessionId)` for both, and `onDeliver` also clears `finalMessage`. The rule, stated once (requirement 1.17): a close timer is cancelled when a prompt is enqueued and again when it is delivered, and none is armed while `turnQueue.pending() > 0`, neither at a `Turn_End` nor after an agent message chunk, because a hung turn followed by a webhook prompt queued behind it would otherwise be closed at minute 6 with the prompt still waiting. Once the prompt is delivered `pending()` is 0 again and the next agent message or `Turn_End` of its turn arms the timer as usual; the queue is looked up through the registry at call time, because the `onTurnEnd` handler and the notification consumer are registered before the queue exists.

Notification categories. `translateNotification` (`src/session-mgr.ts:443`) takes the entry `type` from `params.type`, falling back to `notification.method` (`ACPNotification = { method: string; params: unknown }`, `src/acp.ts:6`), and copies every other params field into the `StreamEntry`. The pure classifier `classifyNotification` maps a notification to the categories this spec depends on:

| Notification `method` / `params.type` | Category | Message-text field |
|---|---|---|
| `session/update` with `update.sessionUpdate` = `agent_message_chunk` (`src/ui/logic.ts:427-432`) | Agent message | `update.content.text` (`src/ui/logic.ts:433-438`) |
| Legacy flat `agent_message` entry (`src/ui/logic.ts:473-474`) | Agent message | `entry.content` (`asText(entry.content)`) |
| `session/notification` with `params.type` = `tool_call` or `mcp_call` (`src/pretty-print.ts:37`) | Tool call | - |
| `session/notification` with `params.type` = `tool_result` or `tool_call_update` (`src/session-mgr.ts:973`) | Tool call | - |
| `session/update` with `update.sessionUpdate` = `tool_call` or `tool_call_update` (`src/ui/logic.ts:439-447`) | Tool call | - |
| `session/update` with `update.sessionUpdate` = `agent_thought_chunk` | Agent activity (not a message) | - |
| `quota/status_update` as `notification.method` or `params.type` (the event wave 3 parks on) | Usage/quota update; `quotaExceeded` is true when a `pools[].meters[]` entry has `status` `exceeded` | - |
| `_kiro.dev/metadata` (`src/ui/logic.ts:468`) | Usage/quota update | - |
| Any other notification: `session/request_permission` (`src/acp.ts:274`), other `_kiro.dev/*`, an unknown `session/update` kind | Agent activity (not a message) | - |

Agent messages, tool calls and agent activity are real events: all three count as agent activity for the close timer, the resend probe and quiet time, so an agent that is running tools or thinking is never treated as quiet; only an agent message can contribute to the final message text. Usage/quota updates are not real events and count as none of them. An unlisted notification defaults to agent activity, so a live turn is never cancelled or closed because the classifier did not know its shape. `classifyNotification` is the single place that decides the category, and `startNotificationConsumer` (`src/session-mgr.ts:948`) and the resend probe both call it.

Timer precedence: while a `Turn_End_Close_Timer` is armed for a session, the session's `Inactivity_Timer` is suspended, so `resetInactivityTimer` (`src/session-mgr.ts:822`) cannot terminate the session with `timeout_inactivity` (default `inactivityMinutes: 5`, `src/session-mgr.ts:341`) before a `turnEndCloseMinutes` of 6 elapses. The inactivity timer resumes when the close timer is cancelled or fires. "Suspended" has two parts. Arming a close timer or a resend probe first clears the inactivity timer that is already pending: `startNotificationConsumer` calls `resetInactivityTimer` at `src/session-mgr.ts:953` on the very notification that precedes the turn end, so a 5-minute inactivity timer is already running when the close timer is armed and would fire `timeout_inactivity` before a 6-minute close timer; arming therefore does `clearTimeout(state.inactivityTimer)` and sets it to `undefined`. And `resetInactivityTimer` itself does nothing while a close timer or a resend probe is armed for the session, because `startNotificationConsumer` calls it on every notification (`src/session-mgr.ts:953`), usage and quota updates included, and would otherwise re-create the timer. The consumer calls `resetInactivityTimer` again when the close timer or probe is cancelled, fires or stops, which starts a fresh `Inactivity_Timer`.

Timer cleanup: `clearSessionTimers` (`src/session-mgr.ts:803-819`) clears only the inactivity, lifetime and grace timers, and the `shutdown` loop (`src/session-mgr.ts:1756-1760`) clears the same three. `terminateSession`, kill, max lifetime, subprocess exit and shutdown all end a session through those two places, so both gain the close timer (`TurnEndCloseTimerState`) and the resend-probe timers (and `completeSession` clears them too, see Completion): a close timer left running (up to 45 minutes) would fire for a removed session and call `verify` or `completeSession`, whose "No active session found" throw the fire handler does not catch, and a pending timer would keep the daemon alive at shutdown. Each fire handler also returns early when `!registry.has(sessionId)`.

Completion: `completeSession` (`src/session-mgr.ts:1416`) clears only the inactivity timer (`:1487-1491`) and keeps the session registered through the grace period (`gracePeriodAfterMergeSeconds`, any non-negative integer), and `startNotificationConsumer` keeps classifying agent messages during that period, which would re-arm the close timer; with a grace period longer than `turnEndCloseMinutes` the timer would then fire on a session that is already completing and call `completeSession` a second time (a second `session_ended`, a second `onSessionEnd`, a replaced grace timer). So `completeSession` also clears the close timer and the resend probe, and neither is armed while `state.completionFlag` is set or `state.graceTimer !== undefined`. The `meta.json` open-PR guard is cached in a per-session `hasOpenPR` value that starts unfilled, never as "no open PR": the arm path fills it from `meta.json` the first time it is needed (the first agent message chunk or `Turn_End` of the session, which includes a session resumed by `resumeSessions` whose `meta.prs` already holds unmerged entries), refreshes it from `meta.json` at every `Turn_End`, and `registerPR` sets it to open; the re-arm after each later agent message chunk reuses the filled value, so streaming costs no synchronous file read per chunk. When `meta.json` cannot be read the value stays unfilled and the timer is not armed (Requirement 1.6).

Config: `turnEndCloseMinutes?: number` is added as an optional field of `SessionTimeoutConfig` (`src/config.ts:11`), the type of `AgentRouterConfig.sessionTimeout` (`src/config.ts:38`), validated as an integer greater than or equal to 0 in the `sessionTimeout` parsing block (`src/config.ts:245-280`, `FatalError` on a negative or non-integer value; `0` disables the timer per Requirement 1.3), set by the parser only when the key is present and assembled into the final config at `src/config.ts:836`, and read as `turnEndCloseMinutes ?? TURN_END_CLOSE_DEFAULT_MINUTES` (6) in `src/session-mgr.ts`; `DEFAULT_SESSION_TIMEOUT` (`src/session-mgr.ts:340`) is not changed, so the three-field `sessionTimeout` literals that existing config tests and `createSessionManager` fixtures build still typecheck and each task stays green on its own. For any `N` greater than 0 the timer fires after `N` minutes of quiet time.

Fire-time handling: at fire time the handler calls `setCompleting(sessionId, true)` (`src/session-mgr.ts:686`) the way the inactivity watchdog does (`src/session-mgr.ts:842`), calls `verify(sessionId)` raced against `verifyDeadlineMs` exactly as the watchdog does (`src/session-mgr.ts:844-850`; a timeout counts as `github_error`), inspects its result, and clears `completing` afterwards. The handler records the close timer's arm generation (a per-session `closeTimerGeneration` number that every arm and every cancel of the close timer increments) when it starts. After the `verify` await, and before it acts on the result, it re-checks three things: the generation is unchanged (the timer it fired is still the armed one), no real agent event and no prompt enqueue has happened since it fired (`turnQueue.pending() === 0`; an event or an enqueue cancels the timer through row 1, 8 or 12 of the state machine and so changes the generation), and `registry.has(sessionId)` still holds. When the session is gone the handler returns without touching anything. When the generation changed or `pending() > 0`, it aborts the close: it clears `completing`, calls none of `completeSession`, `handleVerifiedMerged` or the extracted cleanup, creates no timer (a re-armed timer stays as the event left it, so no handle leaks, and the `github_error` re-arm is skipped too), and resumes the `Inactivity_Timer` when neither the close timer nor the resend probe is armed. `verify` is optional (`src/session-mgr.ts:491`): when it is not wired the handler skips this step and calls `completeSession` directly; on that path `completeSession` cannot throw `OpenPRsError`, because the guard sits inside its `if (verify !== undefined)` block (`src/session-mgr.ts:1432-1448`), so the arm-time check of Requirement 1.6 is the only open-PR protection there. The handler first returns without doing anything when `!registry.has(sessionId)`, because any other end clears the close timer (see "Timer cleanup") and a late fire must never reach `verify` or `completeSession` of a removed session. `prs_still_open` -> do not close; cancel the close timer and resume the suspended `Inactivity_Timer`. `github_error` -> log the error and re-arm the close timer, with the same duration as the original, for at most `TURN_END_GITHUB_ERROR_MAX_RETRIES` (3) consecutive retries (the count resets when a real agent event cancels the timer or when `verify` returns any other result); when the retry count reaches the limit, resume the `Inactivity_Timer` instead of re-arming again; never close silently. `verified` -> the handler itself does not call `completeSession`. The verifier's own callback ran while `completing` was set, and `handleVerifiedMerged` (`src/session-mgr.ts:1581`) returns early in that state (`src/session-mgr.ts:1584-1587`), so the handler clears `completing` first. For `termination_reason` `merged` it then calls `handleVerifiedMerged(sessionId)`, which calls `manager.completeSession(sessionId, 'merged')` (`src/session-mgr.ts:1587`): the session ends through `completeSession`'s 60-second grace timer (`src/session-mgr.ts:1500-1520`), and only after the grace period does it leave the registry, get its agent killed and fire `onSessionEnded`. For `closed_without_merge` the handler must not call `handleVerifiedMerged`, which would write a `session_ended` entry with reason `merged`; it runs the inactivity watchdog's verified-result cleanup directly (`src/session-mgr.ts:917-936`: `fireOnSessionEnded` with the reason read from meta, `registry.remove`, `clearSessionTimers`, `clearPendingWakesForSession`, `removeSessionWorktree`, `sessionStates.delete`, `markTerminalAndNotifyReaper`, `onSessionEnd`, `acp.kill()`), which task 6.1 extracts into one private function used by both callers. `unknown_session` -> cancel the close timer, resume the suspended `Inactivity_Timer` and take no further close action. Only when `verify` reports `no_prs` or `already_verified`, or when no `verify` is wired, does the handler call `completeSession` with the reason string above. Every `completeSession` call from the handler carries a `.catch`, the way `handleVerifiedMerged` does (`src/session-mgr.ts:1587-1590`), from the first task that makes the call: a rejection (`OpenPRsError` or `GitHub verification failed` at `src/session-mgr.ts:1442`-`1446`, `No active session found`, or anything else) is logged, cancels the close timer and resumes the `Inactivity_Timer` (Requirement 1.18), so a GitHub outage never leaves an unhandled rejection. Task 7.1 then refines the two verification throws: an `OpenPRsError` gets the `prs_still_open` treatment (Requirement 1.12), and `GitHub verification failed` gets the `github_error` treatment (counted toward `TURN_END_GITHUB_ERROR_MAX_RETRIES`, Requirement 1.13), so no throw can re-arm the timer without a limit.

```typescript
// Private helpers inside createSessionManager (src/session-mgr.ts); NOT added to the exported SessionManager interface, so no existing fake of it changes
interface SessionManagerInternals {
  // existing methods ...
  
  // NEW: Starts or resets the turn-end-close timer.
  // finalMessage: the last agent message text before Turn_End.
  resetTurnEndCloseTimer(sessionId: string, finalMessage: string): void;
  
  // NEW: Cancels the timer explicitly (e.g., when a new event arrives).
  cancelTurnEndCloseTimer(sessionId: string): void;
}
```

Decision: Co-located with `Inactivity_Timer` and `enforceMaxLifetime` to share the same session state object, preventing timer race conditions. Rejected distributed ownership in `continuous-runner.ts`. Runner integration: `RETRYABLE_TERMINATIONS` (`src/continuous-runner.ts:49`) treats reasons starting with `ended_without_report` as retryable, so `notifySessionEnded` retries with backoff and counts the end toward `repeated_failure` (a run stops with `repeated_failure` after `REPEATED_FAILURE_LIMIT` (3) consecutive non-merged ends).

| Input | Result |
|---|---|
| `Turn_End` recorded | Timer starts with `TURN_END_CLOSE_DEFAULT_MINUTES` (or `TURN_END_CLOSE_WAIT_MINUTES` when `TURN_END_WAIT_MESSAGE_REGEX.test(finalMessage)` is true at arm time: a plain match anywhere in the message text, not a full-string match) |
| Close timer armed | Inactivity timer suspended; resumes when the close timer is cancelled or fires |
| `turnEndCloseMinutes` is `TURN_END_CLOSE_DISABLED` (0) | Timer is not started |
| Final message matches `TURN_END_LIMIT_MESSAGE_REGEX` | Timer is not started |
| Open `Registered_PR` exists (a `meta.json` `prs` entry without `merged_at`, `src/session-files.ts:45`; if reading `meta.json` fails, log a warning and do not start the timer, because the `OpenPRsError` throw of `completeSession` exists only when `verify` is wired, so on the unwired path this check is the only protection; `merged_at` is written only by the verifier when it confirms the PRs merged, `src/verify-session.ts:131`, so a PR that is merged but not yet verified, or closed without merge, still counts as open here; `shortcut: arm-time openness is a local check, the fire-time verify is the authority, upgrade to a getPullState call if sessions with closed PRs keep missing the close`) | Timer is not started |
| All `prs` entries have `merged_at` | Timer is started |
| `Turn_End` or an agent message chunk arrives while `turnQueue.pending() > 0` | Timer is not started (the queued prompt is delivered next) |
| A quota status `exceeded` arrived after the last agent message (`quotaExceeded` flag set) | Timer is not started; an armed timer is cancelled when the status arrives; the next agent message clears the flag |
| Session completing (`completionFlag` set or a grace timer present) | No close timer or probe is armed; `completeSession` cleared any that was armed |
| An agent message arrives | Any armed timer is cancelled, the chunk is appended to `finalMessage`, and the timer is re-armed with that message as the new candidate final message (so it fires after the last message) |
| A tool call or other agent activity arrives, or the turn queue starts sending a prompt (any source, the resume prompt and a resend included) | Timer is cancelled (and `finalMessage` cleared for a tool call or prompt); it restarts at the next `Turn_End` or agent message; usage/quota updates neither cancel nor re-arm it |
| A prompt is enqueued (any source) while the timer is armed | Timer is cancelled at enqueue (`onEnqueue`); `finalMessage` is kept until delivery clears it |
| Usage/quota update without an `exceeded` meter arrives while the close timer is armed | Timer unchanged; `resetInactivityTimer` still does nothing, so the suspended `Inactivity_Timer` is not re-created |
| Timer fires, `verify` reports `prs_still_open` | Close timer cancelled, `Inactivity_Timer` resumed; session not closed |
| Timer fires, `verify` reports `github_error` | Error logged; timer re-armed up to `TURN_END_GITHUB_ERROR_MAX_RETRIES` (3) times, then `Inactivity_Timer` resumed |
| Timer fires, `verify` reports `verified` with `termination_reason` `merged` | `completing` cleared, then `handleVerifiedMerged(sessionId)` called by the handler; it reaches `completeSession(sessionId, 'merged')` and its 60-second grace timer, after which the session leaves the registry, the agent is killed and `onSessionEnded` fires; the handler itself makes no `completeSession` call |
| Timer fires, `verify` reports `verified` with `termination_reason` `closed_without_merge` | The extracted watchdog cleanup runs directly (no `handleVerifiedMerged`, so no `merged` stream entry): registry removal, worktree removal, `onSessionEnd`, `onSessionEnded`, agent kill |
| Timer fires and the session is no longer registered | Handler returns without calling `verify` or `completeSession` |
| Session ends another way (kill, terminate, max lifetime, subprocess exit, shutdown) while the close timer is armed | Close timer cleared by `clearSessionTimers` / the `shutdown` loop; `completeSession` clears it itself |
| Timer fires, `completeSession` throws `OpenPRsError` | Same as `prs_still_open` |
| Timer fires, `completeSession` throws `GitHub verification failed` | Same as `github_error` (counted toward the retry limit) |
| Timer fires, `verify` reports `unknown_session` | Close timer cancelled; no further close action |
| Timer fires | `completeSession(reason: "ended_without_report: <truncated first line>")` |

Tests: `test/tier1/session-mgr-turn-end.test.ts`: `testTurnEndCloseTimerStarts` (before the firing task, "armed" is observed with fake timers and a `setTimeout` spy, see the rules in `tasks.md`), `testSessionManagerReadsSixWhenUnset` (no `turnEndCloseMinutes`: the spy sees 360000 ms), `testTurnEndCloseTimerCancelled`, `testTurnEndCloseSchedulesDefaultMinutes`, `testTurnEndCloseSchedulesWaitMinutes`, `testFinalMessageJoinsChunks` (chunks `Task ` and `complete` give reason `ended_without_report: Task complete`), `testAgentMessageRearmsTimer`, `testToolCallCancelsTimer`, `testThoughtChunkCancelsTimer`, `testUsageUpdateDoesNotCancelCloseTimer`, `testUsageUpdateDoesNotRestartInactivityWhileSuspended`, `testTurnEndCloseTimerFiresAtCorrectTime`, `testTurnEndCloseTimerFiresWithTruncatedDetail`, `testTurnEndCloseEmptyFinalMessageDetail`, `testCloseTimerSuspendsInactivityTimer` (fake timers with `inactivityMinutes: 5` and `turnEndCloseMinutes: 6`; asserts no `timeout_inactivity` at 5 minutes), `testTurnEndCloseRespectsDisabledConfig`, `testTurnEndCloseSkipsOnLimitRegex`, `testTurnEndCloseSkipsOnOpenPR`, `testTurnEndCloseArmsWhenAllPRsHaveMergedAt`, `testDeliveredPromptCancelsCloseTimer`, `testResumePromptCancelsCloseTimer`, `testEndTurnWithPendingPromptDoesNotArm`, `testCompleteSessionClearsCloseTimer`, `testCloseTimerNotArmedWhileCompleting`, `testNoCloseTimerArmedDuringGracePeriod`, `testGraceLongerThanCloseTimerFiresNothing` (regression guard), `testChunkRearmDoesNotReadMeta`, `testPromptEnqueuedCancelsArmedCloseTimer`, `testNoArmFromChunkWhilePromptPending`, `testHungTurnWithQueuedPromptNeverCloses` (an agent message arms the timer, a webhook prompt is queued at minute 2 behind the busy turn: no `completeSession` at minute 6), `testRegisterPRCancelsArmedCloseTimer`, `testResumedSessionWithOpenPRDoesNotArmOnChunk`, `testTurnEndCloseSkipsWhenMetaUnreadable`, `testTurnEndCloseSkipsAfterQuotaExceeded`, `testQuotaExceededCancelsArmedTimer`, `testAgentMessageClearsQuotaExceeded`, `testCompleteSessionRejectionIsCaught`, `testFireTimeOpenPRResumesInactivityTimer`, `testFireTimeOpenPRsErrorResumesInactivityTimer`, `testFireTimeGithubErrorRearmsTimer`, `testFireTimeGithubErrorResumesInactivityAfterLimit`, `testFireTimeVerifiedMergedGoesThroughHandleVerifiedMerged` (asserts `completeSession` is reached only through `handleVerifiedMerged` and that the session leaves the registry after the grace period), `testFireTimeVerifiedClosedWithoutMergeCleansUpDirectly` (no `merged` stream entry), `testFireTimeUnknownSessionCancelsTimer`, `testArmingCloseTimerClearsPendingInactivityTimer`, `testKillWithArmedCloseTimerClearsIt`, `testShutdownClearsCloseTimer`, `testLateCloseTimerFireIsNoOp`, `testGithubErrorRetryCountResets`, `testVerifyDeadlineCountsAsGithubError`, `testUnwiredVerifyCallsCompleteSession`, `testReferenceScenarioTurnEndClose`. `test/tier1/turn-end-stop-reason.test.ts`: `testNewSessionWithPromptReportsStopReason`, `testSendPromptReportsStopReason`, `testOnTurnEndIsOptionalOnFakes`. `test/tier1/notification-classifier.test.ts`: one test per row of the category table and one for the default row (`testClassifyAgentMessageCarriesText`, `testClassifyToolCalls`, `testClassifySessionUpdateToolCall`, `testClassifyThoughtChunkIsActivity`, `testClassifyMetadataIsUsageUpdate`, `testClassifyQuotaStatusUpdateEventIsUsageUpdate`, `testClassifyQuotaExceededMeterSetsFlag`, `testClassifyUnlistedIsActivity`). `test/tier1/config-turn-end-close.test.ts`: `testTurnEndCloseMinutesAbsentLeavesFieldUnset`, `testNegativeTurnEndCloseMinutesRejected`, `testNonIntegerTurnEndCloseMinutesRejected`. `test/tier1/turn-queue-on-deliver.test.ts`: `testOnDeliverCalledBeforeSendPromptForEverySource`, `testOnEnqueueCountsPendingBeforeCallback`. `test/tier1/continuous-runner-retryable.test.ts`: `testEndedWithoutReportIsRetryable`, `testUnknownReasonStillStopsRun`.

### C2. PromptCmdPrefixResolver (Requirements: 2)

Lives in `bin/agent-router.ts` (existing).

Extends `cmdPrompt` (line 216) to parse `--session-id` and resolve it via the existing `resolveSessionPrefix(prefix: string): string` function (`bin/agent-router.ts:56`), called before the `sendToDaemon` request in the `inject_prompt` branch (line 304), mirroring how `cmdTail` (line 488) and `cmdTerminate` (line 540) use it. `resolveSessionPrefix` takes only the prefix string: it reads candidate session ids from the session directories under `<AGENT_ROUTER_HOME>/sessions` itself (`bin/agent-router.ts:57-62`), returns the full id on a unique match, and on zero match or ambiguity writes its own error to stderr and exits with code 1 — it never returns null or an array. Handles exact IDs, short prefixes of any length, zero-match, and multi-match scenarios.

```typescript
// Modification to cmdPrompt in bin/agent-router.ts
function cmdPrompt(args: string[]) {
  // ... existing argument parsing ...
  
  // NEW: resolve --session-id before sending to the daemon.
  // resolveSessionPrefix exits the process itself on zero match or ambiguity.
  const resolvedSessionId = resolveSessionPrefix(inputSessionId);
  // pass resolvedSessionId to daemon via sendToDaemon (line 304)
}
```

Decision: Reuse `resolveSessionPrefix` directly to avoid duplicating prefix-matching logic. Rejected a separate CLI-level resolver, because the function already resolves prefixes against the sessions directory and already prints the exact zero-match and ambiguous messages Req 2.2/2.3 require; its own `process.exit(1)` supplies the exit code without extra CLI code.

| Input | Result |
|---|---|
| Exact 36-char `Full_Session_Id` | Passes ID to daemon |
| Prefix of any length matching exactly one session | Passes resolved `Full_Session_Id` to daemon |
| Prefix matching zero sessions | Exits code 1, prints `Error: no session matching prefix "<p>"` on stderr |
| Prefix matching 2+ sessions | Exits code 1, prints `Error: ambiguous prefix "<p>" matches <n> sessions:` followed by matching IDs one per line |

Test harness: `resolveSessionPrefix` is not exported and `bin/agent-router.ts` calls `main()` on import (`bin/agent-router.ts:1253`), so these tests run the real CLI as a subprocess: each test creates a temporary `AGENT_ROUTER_HOME` with empty session directories named after the ids under test, starts a stub Unix domain socket server at `<AGENT_ROUTER_HOME>/sock` that records the one `inject_prompt` request and replies `{ ok: true }`, and spawns `node bin/agent-router.mjs prompt --session-id <prefix> --file <tmpfile>` with `child_process.spawn` (`node bin/agent-router.mjs` is the existing entry point, `bin/agent-router.mjs`), where `<tmpfile>` holds the text `hi`. `cmdPrompt` has no `--prompt` flag (`bin/agent-router.ts:227-242`) and reads its text from `--file` or from stdin (`bin/agent-router.ts:252-260`); a spawned child has a non-TTY stdin that would block until EOF, so the test passes `--file` (or writes `hi` to the child's stdin and closes it). Exit code, stderr and the recorded request field `session_id` (`bin/agent-router.ts:306`) are asserted. The stub socket needs no daemon and no network.

Tests: `test/tier1/bin-prefix-resolution.test.ts`: `testExactIdPassThrough`, `testValidPrefixResolves`, `testShortPrefixResolves` (a 1-3 character prefix), `testZeroPrefixExitsOne`, `testMultiPrefixListsIds`.

### C3. ResendProbe (Requirements: 3)

Lives in `src/session-mgr.ts` (existing).

Monitors injected prompts whose `PromptSource` is `'router'` or `'webhook'` (`PromptSource = 'cli' | 'webhook' | 'cron' | 'mcp' | 'web' | 'router'`, `src/session-files.ts:62`). The probe is armed inside `injectPrompt` (`src/session-mgr.ts:1316`) when `source` is `'router'` or `'webhook'`, by passing an `onDelivering` callback as a new optional fourth parameter of `turnQueue.enqueue` (after `prompt`, `source` and the existing optional `actor`, so call sites that pass two or three arguments are unchanged; `src/turn-queue.ts` calls it immediately before `acp.sendPrompt`). It is a different hook from the queue-level `onDeliver` of the close timer (see C1): `onDeliver` runs for every prompt and only cancels the close timer, `onDelivering` is per call and arms the probe. The probe therefore starts when this prompt becomes the in-flight turn, not while it waits behind a busy queue, and the `cancel()` below can only cancel this prompt's own turn. While a probe is armed the session's `Inactivity_Timer` is suspended the way the close timer suspends it (`resetInactivityTimer` does nothing while a probe is armed): the inactivity timer was last reset by an agent notification before the delivery and neither `injectPrompt` nor the turn queue resets it, so with the default `inactivityMinutes: 5` and a 5-minute probe `timeout_inactivity` would otherwise fire first or alongside the probe and Requirement 3 would never resend. The inactivity timer restarts only when the probe is cancelled or stops; it stays suspended through the resend and the second quiet period, because restarting it there would again race the probe. Arming from the result of `await turnQueue.enqueue(...)` (`src/session-mgr.ts:1323`) would be too late, because that await resolves only when the turn ends. When no real agent event (an agent message, a tool call or other agent activity, as `classifyNotification` decides; usage and quota updates are not real events) arrives for `PROMPT_RESEND_TIMEOUT_MINUTES` (5), triggers once: calls the session's ACP client `cancel()` (`src/acp.ts:37`, sends `session/cancel`) to abandon the hung turn, resends the original prompt through `turnQueue.enqueue` with `PromptSource` `'router'` (a daemon action: `prompts.log`, the `prompt_injected` entry and `onDeliver` record it as `router`, whatever the source of the original) and its own `onResendDelivering` callback, which only records that the resend was delivered and never calls `startResendProbe`, so a delivered resend cannot start a new probe that would resend again (Decision 3: exactly one retry; the second quiet period is the one the probe itself started when it enqueued the resend); the resend is delivered once the cancelled turn frees the queue. The second quiet period starts when the resend is enqueued, not when it is delivered: an agent that ignores `session/cancel` never frees the queue, so counting from delivery would leave the probe and the suspended inactivity timer waiting until max lifetime (120 minutes). The probe writes stream event `STREAM_EVENT_PROMPT_RESENT` when it enqueues the resend. When the second period ends with the resend still undelivered, the probe writes `prompt_dropped`, resumes the inactivity timer and stops monitoring. If the resent prompt also gets no real agent event for `PROMPT_RESEND_TIMEOUT_MINUTES` (5), the probe logs a warning with `sessionId` and `promptId` and writes stream event `prompt_dropped` (fields per `StreamEntry`, `src/session-files.ts:6`: `ts`, `source: "router"`, `type: "prompt_dropped"`, `promptId`), then stops monitoring. Usage and quota update events do not reset the timer. If the agent responds with a real agent event, the probe cancels. No probe is armed while the session is completing, and `completeSession` clears an armed one (see C1, Completion). Does not apply to prompts with source `cli`, `cron`, `mcp` or `web`. The resume prompt is probed too (requirements Q8): `resumeSessions` enqueues it directly at `src/session-mgr.ts:1732`, bypassing `injectPrompt`, and passes the same private arming function as the `onDelivering` argument, so a resumed session that hangs on reload gets the resend. If the resend `turnQueue.enqueue` rejects, the probe logs a warning with `sessionId` and `promptId`, writes a `prompt_dropped` stream event, stops monitoring and resumes the inactivity timer.

```typescript
// Private helpers inside createSessionManager (src/session-mgr.ts); NOT added to the exported SessionManager interface, so no existing fake of it changes
interface SessionManagerInternals {
  // existing methods ...
  
  // NEW: Starts a resend probe for an injected prompt.
  startResendProbe(sessionId: string, promptId: string, originalPrompt: string): void;
  
  // NEW: Cancels the probe if the agent responds before timeout.
  cancelResendProbe(sessionId: string, promptId: string): void;
}
```

Decision: Ownership in `session-mgr.ts` ensures the probe sees the exact event stream (agent messages, tool calls, usage/quota updates) and can distinguish injected vs. agent-initiated prompts. Rejected `continuous-runner.ts`, which lacks granular event visibility.

| Input | Result |
|---|---|
| Injected prompt delivered, no agent response for 5 min | Resend once, write `prompt_resent` stream event; the second quiet period runs from the resend's enqueue |
| Resend never delivered (the agent ignored `session/cancel`) | Second period ends: `prompt_dropped` written, `Inactivity_Timer` resumed |
| Session ends another way (kill, terminate, max lifetime, subprocess exit, shutdown) | Probe timers cleared with the other session timers; a late fire returns early because the session is no longer registered |
| Probe armed | `Inactivity_Timer` suspended until the probe is cancelled or stops, so `timeout_inactivity` cannot fire before `prompt_resent` |
| Real agent event arrives (an agent message, a tool call or other agent activity) | Cancel probe |
| Usage or quota update event arrives | Ignored by probe, timer continues |
| Prompt with source `cli`, `cron`, `mcp` or `web` | Probe does not apply |
| Resent prompt, still no real agent event for 5 min | Log warning, write `prompt_dropped` stream event, stop monitoring, resume `Inactivity_Timer` |
| The resend is delivered | `onResendDelivering` records it; no new probe is armed |
| Session completing | No probe armed; `completeSession` clears an armed one |
| Resume prompt enqueued by `resumeSessions` at `src/session-mgr.ts:1732` | Probed like any `router` prompt: armed at its delivery through the same arming function |
| Injected prompt waits behind a busy turn queue | Probe not armed until the queue delivers the prompt (`onDelivering`); the in-flight turn is never cancelled for it |

Tests: `test/tier1/session-mgr-resend.test.ts`: `testResendProbeStarts`, `testResendProbeCancels`, `testResendProbeCancelsOnAgentResponse`, `testResendProbeTriggersOnce`, `testResendProbeWritesStreamEvent`, `testResendProbeCancelsInFlightTurn`, `testResendProbeWritesPromptDroppedAfterSecondQuietPeriod`, `testResendProbeEnqueueRejectionWritesPromptDropped`, `testResendProbeNotArmedWhileQueueBusy`, `testResendProbeSuspendsInactivityTimer` (`inactivityMinutes: 5`: `prompt_resent` is written before any `timeout_inactivity`), `testArmingProbeClearsPendingInactivityTimer`, `testHungTurnIgnoringCancelDropsAfterSecondPeriod`, `testKillWithArmedProbeClearsIt`, `testLateProbeFireIsNoOp`, `testResendProbeIgnoresUsageUpdates`, `testResendDeliveryDoesNotArmSecondProbe`, `testResendUsesRouterSource`, `testProbeNotArmedWhileCompleting`, `testCompleteSessionClearsResendProbe`, `testResendProbeCountsThoughtChunksAsActivity`, `testResendProbeExcludedFromAgentInitiatedPrompts`, `testResumePromptArmsResendProbe`, `testShutdownClearsResendProbe`. `test/tier1/turn-queue-on-delivering.test.ts`: `testOnDeliveringCalledBeforeSendPrompt`, `testOnDeliveringIsTheFourthParameterAfterActor`.

### C4. GreenPRBypass (Requirements: 4)

The component decides on the `PR_Check_Status` value defined in the requirements glossary.

Lives in `src/session-mgr.ts` (existing).

Hooks into the `Inactivity_Timer` fire path, after the `verify` race resolves and before the `timeout_inactivity` write (`src/session-mgr.ts:866-915`, after line 881). Before terminating the session, `tryGreenPRBypass` calls `checkGreenPRs`, which checks the `Registered_PR`s that have no `merged_at` for `Green_PR_State`; an entry with `merged_at` is already merged and is skipped, and with no entry left (every PR merged, or none registered) there is no bypass (open + every check concluded `success` or `skipped`; zero check runs, or any check with a `null` conclusion, means NOT green). For each `meta.prs` entry (its `repo` is `owner/name`; split it into `owner` and `repo`) it first calls `GitHubClient.getPullState(owner, repo, prNumber)` (`src/github.ts:44`) with the entry's `pr_number` and requires `state === 'open'` and a non-null `headSha` (a `null` `headSha`, or any other `state`, means NOT green); only then it reads that head commit's check runs through the real GitHub client call `GitHubClient.getCheckRunsForRef(owner, repo, headSha)` (`src/github.ts:51`, returning `CheckRunSummary[]` with `conclusion: string | null`, `src/github.ts:36`) on a client built with `createGitHubClient` (`src/github.ts:162`). The client is optional (`github?: GitHubClient`, `src/session-mgr.ts:482`): a missing client, a thrown error, or a non-200 response means not green, and the daemon logs a warning before letting the termination proceed. If green and the per-session `green_pr_injected` flag is not set, injects `GREEN_PR_PROMPT_TEXT` through `injectPrompt` with `PromptSource` `'router'` (so the resend probe also watches it) without awaiting it (it resolves only at turn end), restarts `Inactivity_Timer`, and sets the flag in `meta.json` under the key `green_pr_injected` (a new optional `boolean` of `SessionMeta`, snake_case like `shutdown_at` and `resume_count`); `tryGreenPRBypass` reads that key from `meta.json` rather than from memory, so the injection fires at most once per session even after a daemon restart and resume (`resumeSessions` reads the same `meta.json`), and the flag is checked only at fire time. If the injection promise rejects, the daemon logs a warning, writes no `prompt_injection_failed` event of its own (when `sendPrompt` fails the turn queue has already written one, `src/turn-queue.ts:60-67`; a `Session draining` rejection is only logged), clears the `Inactivity_Timer` it just restarted, and terminates the session with `timeout_inactivity` as if the bypass had not triggered, but only while `registry.has(sessionId)` and `sessionStates.has(sessionId)` still hold (the `shutdown` loop clears `sessionStates` at `src/session-mgr.ts:1756-1762`, and `turnQueue.drain()` rejects every pending prompt at shutdown, `src/session-mgr.ts:1843-1845`); otherwise the rejection is only logged, so a resumable session is not marked failed. If the second `Inactivity_Timer` fire occurs without completion, terminates as usual.

```typescript
// Private helpers inside createSessionManager (src/session-mgr.ts); NOT added to the exported SessionManager interface, so no existing fake of it changes
interface SessionManagerInternals {
  // existing methods ...
  
  // NEW (pull request 13): decides whether the session is in green state.
  // Async: performs GitHub calls. Returns true only when at least one registered PR
  // has no `merged_at`, every such PR is in Green_PR_State and `green_pr_injected`
  // is not set in meta.json; false otherwise (including a missing client or a GitHub error).
  checkGreenPRs(sessionId: string): Promise<boolean>;

  // NEW (pull request 14): called from the Inactivity_Timer fire path. Calls
  // checkGreenPRs and, when it is true, injects GREEN_PR_PROMPT_TEXT, sets the flag
  // and restarts the timer. Returns true if the bypass triggered, false if the
  // normal timeout proceeds.
  tryGreenPRBypass(sessionId: string): Promise<boolean>;
}
```

Decision: Check runs only when `Inactivity_Timer` is about to fire, not continuously, to minimize GitHub API calls. Rejected continuous polling, because it wastes quota and complicates state. The bypass is a one-time injection per session, guarded by the `green_pr_injected` flag persisted in `meta.json` and checked only at fire time.

| Input | Result |
|---|---|
| `Inactivity_Timer` about to fire, at least one PR without `merged_at`, every such PR green, flag not set | Inject `GREEN_PR_PROMPT_TEXT`, restart `Inactivity_Timer`, set `green_pr_injected` |
| `Inactivity_Timer` about to fire, any PR without `merged_at` not green, or every PR has `merged_at` | Allow termination as usual |
| Injection rejects after `sendPrompt` failed | One `prompt_injection_failed` event (the turn queue's), warning logged, session terminated with `timeout_inactivity` |
| `getPullState` reports a `state` other than `open`, or a `null` `headSha` | Not green: allow termination as usual |
| PR has zero check runs, or any check `conclusion` is `null` | Not green: allow termination as usual |
| `github` client missing, call throws, or non-200 response | Not green: log a warning, allow termination as usual |
| Second `Inactivity_Timer` fire, agent didn't complete green prompt | Terminate session as usual |

Tests: `test/tier1/session-mgr-green-pr.test.ts`: `testGreenPRFlagStartsUnset`, `testCheckGreenPRsFalseWithoutRegisteredPRs`, `testCheckGreenPRsFalseWhenFlagSet`, `testCheckGreenPRsTrueWhenAllOpenPRsGreen`, `testCheckGreenPRsFalseWhenAnyPRNotGreen`, `testGreenPRBypassRejectionAtShutdownDoesNotFailSession`, `testGreenPRBypassInjectsPrompt`, `testGreenPRBypassFiresOnceOnFirstGreen`, `testGreenPRBypassDoesNotTriggerWhenNotGreen`, `testGreenPRBypassZeroChecksNotGreen`, `testGreenPRBypassGithubUnavailableNotGreen`, `testGreenPRBypassRespectsSecondTimeout`, `testGreenPRBypassClosedPROrNullHeadShaNotGreen`, `testGreenPRBypassInjectionRejectionFallsThrough`, `testGreenPRBypassSkipsSecondInjectionAfterRestart` (a fresh session manager reading a `meta.json` with `green_pr_injected: true`), `testGreenPRBypassCancelledConclusionsNotGreen`, `testGreenPRBypassSkipsMergedPR` (one merged and one open green PR: injection), `testGreenPRBypassAllMergedNotGreen`; `testGreenPRBypassInjectionRejectionFallsThrough` also asserts exactly one `prompt_injection_failed` entry.

### C5. CiCheckWordingUpdater (Requirements: 5)

Lives in `src/prompt.ts` (existing).

Modifies `composeCheckRunPrompt` (line 49), which renders the check-run line `Check run "<name>" <verb> (conclusion: <conclusion>).` with the binary verb `const verb = conclusion === 'success' ? 'passed' : 'failed'` (line 53), so `skipped` and `neutral` conclusions are currently rendered as "failed". Replaces that verb with per-conclusion wording: `skipped` -> "was skipped", `neutral` -> "finished neutral". Preserves the existing descriptions for `success` ("passed"), `failure` ("failed"), and every other conclusion, including a `null` conclusion from a check that has not completed (which arrives as `'unknown'` via `payload.check_run.conclusion ?? 'unknown'`, line 52, rendering `failed (conclusion: unknown)`).

```typescript
// Modification to composeCheckRunPrompt in src/prompt.ts (A1)
// Replaces line 53: const verb = conclusion === 'success' ? 'passed' : 'failed';
const verb =
  conclusion === 'success' ? 'passed' :
  conclusion === 'failure' ? 'failed' :
  conclusion === 'skipped' ? 'was skipped' :
  conclusion === 'neutral' ? 'finished neutral' :
  'failed'; // a null conclusion (check not completed) and any other conclusion keep the current fallback
```

Decision: Pure function modification with no new dependencies or state. Rejected adding a separate formatting module, because the change is small and localized to the existing verb line inside `composeCheckRunPrompt`.

| Input | Result |
|---|---|
| Conclusion `skipped` | Text says "was skipped", no "failed" |
| Conclusion `neutral` | Text says "finished neutral", no "failed" |
| Conclusion `success` | Existing description preserved |
| Conclusion `failure` | Existing description preserved |
| Conclusion `null` (check not completed) | Existing description preserved (`failed (conclusion: unknown)`) |

Tests: `test/tier1/prompt-ci-wording.test.ts`: `testSkippedCheckWording`, `testNeutralCheckWording`, `testExistingSuccessAndFailureUnchanged`, `testNullConclusionWordingUnchanged`.

### Timer and probe state machine (C1, C3, C4)

One table for every event that touches the close timer (C), the resend probe (P) or the inactivity timer (I) of a session. The per-component text above and the tasks refer to it; if they disagree, fix the text, not the table.

State per session: C is armed or idle; P is idle, in its first quiet period (waiting) or in its second (resent); I is running or suspended; `finalMessage`; `hasOpenPR` (unfilled, open or none); `quotaExceeded`; `completing` (`completionFlag` set or a grace timer present); the turn queue's `pending()`.

Invariants: (1) I is suspended exactly while C or P is armed, and `resetInactivityTimer` does nothing then; (2) C is never armed while the session is completing, `pending() > 0`, `quotaExceeded` is set, `hasOpenPR` is open or cannot be read, `turnEndCloseMinutes` is 0, or the final message matches `TURN_END_LIMIT_MESSAGE_REGEX`; (3) P is never armed while the session is completing; (4) every end path clears C, P and I, and a late fire of either returns because the session is no longer registered; (5) a probe resends once, and the delivery of its resend never arms a probe.

| # | Event | Close timer C | Probe P | Inactivity timer I and other state |
|---|---|---|---|---|
| 1 | Agent message chunk | Cancel, append to `finalMessage`, clear `quotaExceeded`, re-arm if invariant 2 holds | Cancel (a real event) | Reset by the cancel, then suspended again if C was re-armed |
| 2 | Tool call | Cancel, clear `finalMessage` | Cancel | Reset |
| 3 | Other agent activity (thought chunk, permission request, unlisted notification) | Cancel | Cancel | Reset |
| 4 | Usage/quota update without an `exceeded` meter | Unchanged | Unchanged | `resetInactivityTimer` is a no-op while C or P is armed, otherwise reset as for any notification |
| 5 | Quota update with an `exceeded` meter | Cancel if armed | Unchanged (not a real event) | Set `quotaExceeded`; I resumes when C was the only suspender |
| 6 | `end_turn` stopReason | Refresh `hasOpenPR`, arm if invariant 2 holds | Unchanged: a probe armed at a delivery that produced no event keeps running, and its resend cancels C at delivery | Suspended by the arm |
| 7 | Other stopReason | Unchanged | Unchanged | Unchanged |
| 8 | Prompt enqueued (any source) | Cancel if armed; arming stays blocked while `pending() > 0` (rows 1 and 6) | Unchanged | I resumes when C was the only suspender |
| 9 | Prompt delivered (queue about to call `sendPrompt`) | Cancel, clear `finalMessage` | Arm the first period for a `router` or `webhook` prompt from `injectPrompt` or the resume enqueue, unless completing; a resend's own delivery only records that it happened | Arming P clears a pending I and suspends it |
| 10 | P first period ends with no real event | Unchanged | `cancel()` the ACP turn, enqueue the resend (rows 8 and 9 apply), write `prompt_resent`, start the second period from the enqueue | Stays suspended |
| 11 | P second period ends (or the resend enqueue rejects) | Unchanged | Stop, write `prompt_dropped` | Resume I |
| 12 | `registerPR` | Cancel if armed, `hasOpenPR` := open | Unchanged | I resumes when C was the only suspender |
| 13 | C fires (session registered) | Set `completing`, run `verify` raced against `verifyDeadlineMs`; `prs_still_open`: cancel C; `github_error`: re-arm up to 3 times, then cancel C; `unknown_session`: cancel C; `verified` `merged`: `handleVerifiedMerged` (row 15); `verified` `closed_without_merge`: the extracted watchdog cleanup (row 16); `no_prs`, `already_verified` or no `verify`: `completeSession` (row 15) | Unchanged | Resume I when C is cancelled and not re-armed; a `completeSession` rejection is caught: log, cancel C, resume I |
| 14 | I fires (only possible with neither C nor P armed) | Unchanged | Unchanged | Green-PR check; if green, `injectPrompt` (rows 8 and 9) and restart I, which row 9 clears again when P arms at delivery; otherwise terminate |
| 15 | `completeSession` starts | Cancel, no re-arm while completing | Cancel, no arm while completing | Cleared; the grace timer replaces it |
| 16 | Terminate, kill, max lifetime, subprocess exit, shutdown, watchdog cleanup | Clear | Clear | Clear |
| 17 | A late fire of C or P after row 15 or 16 | Returns (session not registered) | Returns | None |
| 18 | A real agent event, a prompt enqueue or a cancel of C while C's fire handler awaits `verify` (row 13) | The event's own row (1, 8 or 12) runs first and changes the arm generation; when `verify` resolves the handler sees the change (or `pending() > 0`), abandons the close and creates no timer | Unchanged | Resumed by the abort when neither C nor P is armed |

## Data Models

### `TurnEndCloseTimerState` (NEW)
| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `startedAt` | `number` (timestamp) | Yes | - | When the timer was initiated |
| `finalMessage` | `string` | Yes | `''` | The final agent message: every `agent_message_chunk` text since the last prompt delivery or tool call, joined in order |
| `isActive` | `boolean` | Yes | `false` | Whether the timer is currently running |
| `scheduledFiresAt` | `number` (timestamp) | Yes | - | Calculated `startedAt + timeoutMinutes` |

### `ResendProbeState` (NEW)
| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `promptId` | `string` | Yes | - | Identifier for the injected prompt being monitored. Injected prompts carry no id of their own, so task 10.1 generates this id (e.g. via `crypto.randomUUID()`) when the probe is armed |
| `originalPrompt` | `string` | Yes | - | The exact prompt text to resend |
| `lastEventAt` | `number` (timestamp) | Yes | - | Timestamp of the last real agent event (an agent message, a tool call or other agent activity; usage/quota updates do not count) |
| `isActive` | `boolean` | Yes | `false` | Whether the probe is currently running |

### `SessionMeta.green_pr_injected` (NEW)
| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `green_pr_injected` | `boolean` | No | absent (false) | Whether the green-PR prompt has already been injected for this session; at most one injection per session, checked only when the `Inactivity_Timer` fires; it is the only copy of the flag (there is no in-memory field), stored in `meta.json` (`SessionMeta`, `src/session-files.ts:13`) so it survives a daemon restart. |

### Backward compatibility
All new timer and probe state fields are added to the existing session manager state objects in `src/session-mgr.ts`; the one persisted field, `green_pr_injected`, is added to `SessionMeta` in `src/session-files.ts` (optional, so older `meta.json` files read unchanged). Existing tests and behavior continue to function because new fields default to inactive/false and are only accessed by the new timer/probe/bypass logic.

## Correctness Properties

### Property 1: Turn-End Close Timeout Monotonicity
*For any* session where a `Turn_End` occurs, if `TURN_END_WAIT_MESSAGE_REGEX` matches the final message, the `Turn_End_Close_Timer` fires exactly `TURN_END_CLOSE_WAIT_MINUTES` after the `Turn_End` moment, not after the regex match time. If the regex does not match, it fires exactly `sessionTimeout.turnEndCloseMinutes` (any integer N greater than 0; `TURN_END_CLOSE_DEFAULT_MINUTES` when unset) minutes after the `Turn_End` moment.

**Validates: Requirements 1.2, 1.4**

Test: `test/tier1/session-mgr-turn-end.test.ts`: `testTurnEndCloseTimerFiresAtCorrectTime`; property test `test/tier1/session-mgr-turn-end-props.test.ts`: `testTurnEndCloseTimeoutMonotonicity`.

### Property 2: Resend Probe Single Trigger
*For any* injected prompt where no real agent event (agent message, tool call or other agent activity) arrives within `PROMPT_RESEND_TIMEOUT_MINUTES` (5), the `Resend_Probe` triggers exactly once and stops monitoring that prompt.

**Validates: Requirements 3.1, 3.2, 3.5**

Test: `test/tier1/session-mgr-resend-props.test.ts`: `testResendProbeSingleTrigger`.

### Property 3: Green-PR Bypass Single Injection
*For any* session with registered PRs, if the `Inactivity_Timer` fires twice, the green-PR prompt injection fires at most once per session: exactly on the first fire at which every registered PR without `merged_at` (and at least one such PR exists) is in `Green_PR_State` and the `green_pr_injected` flag is unset, and the second fire terminates the session without a second injection.

**Validates: Requirements 4.4, 4.5, 4.6**

Test: `test/tier1/session-mgr-green-pr-props.test.ts`: `testGreenPRBypassSingleInjection`.
