# ROADMAP

Ordered work queue for agent-router sessions. This is the serialized, dependency-ordered
form of the project's specs and backlog: one list of PR-sized items an agent ships **one at
a time**.

**How an agent uses this file:** pick the **first item whose checkbox is unchecked**
(`- [ ] Complete`), implement exactly that one item, and read every file named on the item's
`Spec:` line *before* writing any code. When CI is green, tick the item's box with the PR
number (`- [x] Complete · PR: #<n>`), tick the matching checkboxes in the referenced
`tasks.md` (where one exists), and squash-merge the branch into `development`. **One item per
session — never start a second.** The full session contract lives in
[`prompts/agent-router.md`](prompts/agent-router.md); the conventions and branch model live
in [`AGENTS.md`](AGENTS.md).

Each item is sized for a single reviewable PR (roughly 300–500 lines of new or modified code,
tests included) and is topologically ordered: by the time an agent reaches an item, every
prerequisite it builds on has already merged to `development`. Items are sourced two ways:

- **Spec-backed items** cite a Kiro spec directory and `tasks.md` sub-task numbers, e.g.
  `Spec: .kiro/specs/browser-test-harness/ · tasks 1.1, 2.1`. Read the spec's
  `requirements.md`, `design.md`, and `tasks.md` before coding, and tick the cited sub-tasks
  on merge.
- **Backlog-backed items** cite a `BACKLOG.md` mini-spec, e.g. `Spec: BACKLOG.md § P1.5`.
  The mini-spec is the contract; there is no `tasks.md` to tick, only the ROADMAP checkbox.

For the method used to turn a Kiro spec into queue items, see
[`docs/roadmap-from-kiro-specs.md`](docs/roadmap-from-kiro-specs.md). Strategic phase
direction (what this all builds toward) lives in [`PRODUCT.md`](PRODUCT.md); tactical
mini-specs live in [`BACKLOG.md`](BACKLOG.md).

---

## Active Roadmap

### 152. Structured `blocked` session outcome (wire `report_outcome` for sessions)

`report_outcome` is advertised by `src/mcp-server.ts:164`, but `src/agent-server.ts:781` answers
"not available" because `src/index.ts` never passes `reportOutcomeSink` to `createAgentServer`.
Sessions fall back to `complete_session` with free text, which `src/session-mgr.ts:1366-1373`
stores as `status: completed` (20 "blocked: …" sessions in one week looked like successes). Wire
a session-mode sink: `outcome: "blocked"` ends the session with a new `status: 'blocked'`, a
`blocked` object (`item` required, `reason_code`, `question`, optional `options[]`,
`released_at?: string`) in `meta.json`, and the session-end notification. The cron guard treats `blocked` as clean except a blocked session with no `item` that has not
been released.
Items whose latest session ended `blocked` (derived from meta on disk) are "held": the runner
and the cron prompt pass them to the agent as a skip list, a blocked end neither stops the run
nor counts toward `no_progress`, and the run stops with new reason `all_held` when every open
item is held. The `report_outcome` schema marks `blocked.item` required; if a blocked report
still arrives without `item`, record the session `blocked` and hold the whole run (stop it; the
cron guard does not re-fire) instead of rejecting the call. When a session starts (both the
continuous runner and the one-shot cron path, which must now fetch ROADMAP too), the daemon picks
the first open non-held item, writes its number to `meta.item` (a new `RoadmapTask.item?: string`
field added to `src/roadmap.ts`, reusing the number from the nearest `### N.` heading), and
`composeCronPrompt` says "Work on ROADMAP item N." plus the held list. Add `agent-router unhold
--repo R --item N` to release a hold (without `--item` it releases a whole-run hold): `unhold`
records `blocked.released_at` on that session's meta; `heldItems` ignores released ones. Stop
the run if the same item blocks twice in a row; blocked ends count toward 151's 3-strike
`repeated_failure` cap. `agent-router ls` gains a `Reason` column. Builds on 151's runner
changes. Tier 1: sink writes blocked meta; `blocked.item` required in schema; `heldItems`
derivation including `released_at` and unhold logic; `ls` reason column; guard allows re-fire
after `blocked`; missing item = whole-run hold; same item blocked twice in a row = stop;
consecutive blocked toward 151 cap. Tier 2: an agent calling `report_outcome {outcome:"blocked"}`
ends its session and the next continuous session receives the held item in its skip list; meta
`item` is written at session start.

- Spec: `BACKLOG.md § P2.68`
- Held: spec review round 3 pending (not queued)

---

### 153. Early-stall re-prompt and short ids for `prompt --session-id`

A session whose agent turn ends with no registered PR and no `complete_session` or
`report_outcome` sits silent until the 60-minute inactivity timer (`src/session-mgr.ts:734`);
session `cd8d7297` sent one message and then nothing for an hour. Add
`sessionTimeout.stallRepromptMinutes` (default 10, `0` disables) to `src/config.ts`: when a turn
ends, the session has no registered PR, and no stream event follows for that long, inject one
router prompt ("You stopped without finishing. Continue the item, or call report_outcome with
outcome blocked if you cannot.") and append a `stall_reprompt` stream event; a second stall
falls through to the normal inactivity path. Sessions with a registered PR are not re-prompted
(they wait on CI; item 154 covers that). Also make `agent-router prompt --session-id`
(`bin/agent-router.ts:235-236`) resolve prefixes through `resolveSessionPrefix` (line 56) like
`tail`/`kill`. Uses 152's `report_outcome`. Tier 1: timer fires once, never with a registered
PR, `0` disables; prefix resolution. Tier 2: a fake agent that ends its first turn silently
receives the re-prompt.

- Spec: `BACKLOG.md § P2.69`
- Held: spec review round 3 pending (not queued)

---

### 154. Check watchdog falls back when check-runs is forbidden, and flags missing CI

`src/check-watchdog.ts:75` polls `GET /commits/{sha}/check-runs` every 30 s
(`src/index.ts:935`). For gspivey/edit-director it has returned 403 on every poll since
2026-12-09 (~877 warnings, zero nudges), so a lost CI webhook leaves the session waiting for a
human. On a 403 or 404 from check-runs, fall back to `GET /repos/{o}/{r}/actions/runs?head_sha=`
and then the combined commit status, mapping completed results into the existing
`summarizeConclusion` path. Log `ci_signal_degraded` at most once per repo per hour. Operators
must verify their token has `Checks:read`, `Actions:read`, and `Commit status:read` scopes
before enabling this feature (run one `gh api /repos/{o}/{r}/commits/{sha}/check-runs`,
`gh api /repos/{o}/{r}/actions/runs?head_sha=`, and
`gh api /repos/{o}/{r}/commits/{sha}/status` with the daemon token to confirm none 403);
if the token lacks scope the operator adds it — the daemon never retries with alternate scopes.
Treat a non-200 from any of the three endpoints as a signal failure (unknown), **not** as "CI
did not start": errors never trigger the no-CI nudge. The fallback endpoints (actions/runs and
commit status) exist solely to deliver completed results when check-runs fails — they never
drive the nudge. When check-runs succeeded (200) and returned zero runs for that SHA for 15 minutes,
fire the no-CI nudge **once per head SHA** (a new SHA gets its own nudge): exactly
"CI did not start on <sha>. Call report_outcome with outcome blocked." (no workflow-run advice);
any check-runs error means no nudge. `/health` lists `degraded_repos`
(check-runs failed but a fallback answered) and `blind_repos` (all three endpoints failed).
Tier 1: once per SHA, a new SHA gets its own nudge; degraded-flag de-duplication. Tier 2: a
fake GitHub that returns 403 for all three endpoints sends no nudge; a 200 check-runs with no
results on a fresh SHA fires one nudge.

- Spec: `BACKLOG.md § P2.70`
- Held: spec review round 3 pending (not queued)

---

### 155. Daemon-side disk preflight and build-output cleanup on merge

The session prompts end a session when less than 20 GB is free, the continuous run then stops,
and nothing re-checks (36 h stall 2026-12-11/12). Nothing removes Rust `target/` or
`node_modules/` from a merged session's worktree before the reaper's delayed sweep. Add
`minFreeDiskGb` (default 20, `0` disables), checked with `fs.statfsSync` on `agentRunsDir` by the
continuous runner and the one-shot cron path before spawning. Below it, the run enters a held
`disk_low` phase, sends one notification, re-checks every 10 minutes and resumes on its own;
the one-shot cron path skips and logs. When a session ends `merged` with a registered
`worktree_path`, delete `target/` and `node_modules/` directly under it, guarded by
`isStrictChild` (`src/reaper.ts:48`). The guard resolves the agent-runs directory once at init
(realpath) and is called as `isStrictChild(path.join(wt, d), realpath(agentRunsDir))` for each
`d` in `{target, node_modules}`, so that a symlink escape is refused. Build the cleanup into the
grace window: run it **at grace expiry, next to `removeSessionWorktree`, after the agent process
is killed**. Runs
on at least three paths — `completeSession`, the inactivity-verify path, and 148's
`onVerifiedMerged` callback. Tier 1: preflight holds and resumes with an injected free-space
function; cleanup touches only those two directories under a registered path, refuses a symlink
pointing outside the runs dir (Tier 1: a `node_modules` symlink escaping is refused). Tier 2: a continuous run held on low disk resumes when the fake
free-space value rises.

- Spec: `BACKLOG.md § P2.71`
- Held: spec review round 3 pending (not queued)

---

### 156. One ROADMAP item grammar, no spawn on an empty queue, cron pause gates continuous runs

`parseRoadmap` (`src/roadmap.ts:7-35`) counts any `- [ ]` line as an item, while session prompts
pick only `- [ ] Complete` lines, so old-format lines are orphaned silently and the runner's
empty and no-progress checks (`src/continuous-runner.ts:188-210`) disagree with the agent.
`startRun` spawns even when no item is open (`src/continuous-runner.ts:306-330`; 32
`queue_drained` sessions in one week). `cron pause` (`src/cli-server.ts:281`) does not stop the
repo's continuous run. Make `parseRoadmap` recognise only `- [ ] Complete` / `- [x] Complete` / `- [X] Complete`
lines (with any ` · PR: …` suffix) — regex `^- \[( |x|X)\] Complete( · PR: .*)?$` —
and log one warning listing other unchecked checkbox lines. `startRun` stops with
`queue_empty` without spawning when no item is open. Reuses 152's item-number parsing
(instead of doing it here). Pausing a cron calls `requestStop` on that repo's continuous run
(if any), then stops after the current session; if no run or the run is already stopped,
`requestStop` throws and `cron_pause` treats that as a no-op. `cron list` shows the run
state. Uses 152's held set for "open". Tier 1 for each rule. Tier 2: a paused cron with a
running continuous run does not spawn the next item.

- Spec: `BACKLOG.md § P2.72`
- Held: spec review round 3 pending (not queued)

---

### 204. Web-auth email check matches what the middleware sees

Read `BACKLOG.md § P2.77` in full, then implement it. It has no dependency on other open items.

- Spec: `BACKLOG.md § P2.77`
- [ ] Complete · PR: —

---

### 163. Opencode launch builder

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 2.1. Depends on item 162 (same `src/adapters/` directory; shares no code with it).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · task 2.1
- [ ] Complete · PR: —

---

### 164. Opencode client core: session setup, notifications and `sendPrompt`

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 3.1, 3.2. Depends on items 162 (event mapper and fake binary) and 163 (launch builder).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 3.1, 3.2
- [ ] Complete · PR: —

---

### 165. Opencode client lifecycle: heartbeat, cancel, group termination and start timeout

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 4.1, 4.2. Depends on item 164 (client core).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 4.1, 4.2
- [ ] Complete · PR: —

---

### 166. Opencode config and adapter map

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 5.1, 5.2. Depends on item 165 (client lifecycle).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 5.1, 5.2
- [ ] Complete · PR: —

---

### 167. Adapter in session metadata, resume by name, and the `useWorkerUid` refusal

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 6.1, 6.2, 6.3. Depends on item 166 (adapter map).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 6.1, 6.2, 6.3
- [ ] Complete · PR: —

---

### 168. Pacing helpers and `pacing` config block

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 7.1, 7.2. Depends on item 167 (config and adapter map land first).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 7.1, 7.2
- [ ] Complete · PR: —

---

### 169. Pacing hold for continuous runs and `held_pacing` in `ls`

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 8.1, 8.2. Depends on item 168 (pacing helpers and config).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 8.1, 8.2
- [ ] Complete · PR: —

---

### 170. Starting-session counting and failed-start terminal meta

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 9.1. Depends on items 165 (client termination) and 167 (adapter metadata).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · task 9.1
- [ ] Complete · PR: —

---

### 171. Abort starting sessions at shutdown

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 10.1. Depends on item 170 (starting-session counting).

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · task 10.1
- [ ] Complete · PR: —

---

### 172. Detect a turn end and classify notifications

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 1.1, 1.2. Depends on items 151a and 151b (merged): this builds on their `getConfig`, `startRun` and retry paths.

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 1.1, 1.2
- [ ] Complete · PR: —

---

### 173. Arm, cancel and schedule the close timer

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 2.1, 2.2. Depends on item 172 (event classification and the config field).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 2.1, 2.2
- [ ] Complete · PR: —

---

### 174. Suspend inactivity, clean up and guard completion

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 3.1. Depends on item 173 (the close timer it suspends and clears around).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 3.1
- [ ] Complete · PR: —

---

### 175. Guard the close timer

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 4.1. Depends on item 174 (the timer cleanup and completion guard).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 4.1
- [ ] Complete · PR: —

---

### 176. Fire the close timer

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 5.1. Depends on item 175 (the arm-time guards must land before the timer can fire).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 5.1
- [ ] Complete · PR: —

---

### 177. Handle `verified`, `unknown_session` and an unwired `verify` at fire time

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 6.1. Depends on item 176 (the fire handler).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 6.1
- [ ] Complete · PR: —

---

### 178. Handle `prs_still_open`, `github_error` and the `completeSession` throws at fire time

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 7.1. Depends on item 177 (the terminal `verify` outcomes).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 7.1
- [ ] Complete · PR: —

---

### 179. Retry turn-end closes in the runner and verify the scenario

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 8.1, 8.2, 8.3. Depends on items 176 (fire handler, for the property test) and 178 (retryable outcomes).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 8.1, 8.2, 8.3
- [ ] Complete · PR: —

---

### 180. Extend `prompt` CLI command with session ID prefix resolution

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 9.1, 9.2. No code dependency on the earlier items; it follows item 179 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 9.1, 9.2
- [ ] Complete · PR: —

---

### 181. Arm the resend probe when the queue delivers the prompt

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 10.1. Depends on items 172 (`classifyNotification`) and 174 (completion guard).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 10.1
- [ ] Complete · PR: —

---

### 182. Clean up the resend probe on every end path

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 11.1. Depends on item 181 (the probe state).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 11.1
- [ ] Complete · PR: —

---

### 183. Fire the resend probe, drop and filter

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 12.1, 12.2, 12.3. Depends on item 182 (probe cleanup).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 12.1, 12.2, 12.3
- [ ] Complete · PR: —

---

### 184. Evaluate the green-PR state

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 13.1, 13.2. Depends on item 183 (the resend probe firing logic).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 13.1, 13.2
- [ ] Complete · PR: —

---

### 185. Wire the green-PR bypass into the inactivity watchdog

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 14.1, 14.2, 14.3. Depends on item 184 (the green-PR evaluation helper).

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · tasks 14.1, 14.2, 14.3
- [ ] Complete · PR: —

---

### 186. Update CI check wording in `src/prompt.ts`

Read `.kiro/specs/continuous-mode-papercuts-w1/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 15.1. No code dependency on the earlier items; it follows item 185 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w1/` · task 15.1
- [ ] Complete · PR: —

---

### 187. Blocked status, meta and guards

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 1.1, 1.2. Depends on items 151a and 151b (merged): this builds on their `getConfig`, `startRun` and retry paths. Wave 1 (items 172 to 186) is already queued before it.

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 1.1, 1.2
- [ ] Complete · PR: —

---

### 188. Block operation

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 2.1, 2.2. Depends on item 187 (the `blocked` status and meta).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 2.1, 2.2
- [ ] Complete · PR: —

---

### 189. Session outcome sink

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 3.1, 3.2. Depends on item 187 (`parseBlockedReport`) and item 188 (`blockSession`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 3.1, 3.2
- [ ] Complete · PR: —

---

### 190. Blocked surfaces

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 4.1, 4.2. Depends on item 187 (the `blocked` status).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 4.1, 4.2
- [ ] Complete · PR: —

---

### 191. Check watchdog probes and resolver

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 5.1, 5.2. No code dependency on the earlier items; it follows item 190 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 5.1, 5.2
- [ ] Complete · PR: —

---

### 192. Check watchdog poll and health

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 6.1, 6.2. Depends on item 191 (probe methods and `resolveCiSignal`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 6.1, 6.2
- [ ] Complete · PR: —

---

### 193. Check watchdog CI-start nudge

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 7.1, 7.2. Depends on item 192 (the fallback in `poll` and `getCiHealth`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 7.1, 7.2
- [ ] Complete · PR: —

---

### 194. ROADMAP item parser

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 8.1. No code dependency on the earlier items; it follows item 193 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 8.1
- [ ] Complete · PR: —

---

### 195. Item meta, prompt and item mismatch

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 9.1. Depends on item 194 (item ids in `parseRoadmap`) and item 189 (the outcome sink).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 9.1
- [ ] Complete · PR: —

---

### 196. Runner item selection

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 10.1. Depends on item 195 (`meta.item` and the prompt line).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 10.1
- [ ] Complete · PR: —

---

### 197. One-shot item selection

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 11.1. Depends on item 195 (`meta.item` and the prompt line).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 11.1
- [ ] Complete · PR: —

---

### 198. Hold derivation and release writer

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 12.1, 12.2. Depends on item 195 (`meta.item`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · tasks 12.1, 12.2
- [ ] Complete · PR: —

---

### 199. `unhold` operation and command

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 13.1. Depends on item 198 (hold derivation and the release writer).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 13.1
- [ ] Complete · PR: —

---

### 200. Runner holds

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 14.1. Depends on items 196 (runner item selection) and 198 (hold derivation).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 14.1
- [ ] Complete · PR: —

---

### 201. Blocked end in the runner

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 15.1. Depends on item 200 (hold-aware runner selection).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 15.1
- [ ] Complete · PR: —

---

### 202. One-shot holds

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 16.1. Depends on items 197 (one-shot item selection) and 198 (hold derivation).

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 16.1
- [ ] Complete · PR: —

---

### 203. Blocked-hold prune warnings

Read `.kiro/specs/continuous-mode-papercuts-w2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 17.1. Depends on item 187 (the `blocked` meta); it follows item 202 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w2/` · task 17.1
- [ ] Complete · PR: —

---

### 205. Disk check and config

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 1.1. Depends on items 196 (runner item selection) and 197 (one-shot item selection) of wave 2, next to whose item pick the disk gate sits; wave 2 (items 187 to 203) builds first.

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 1.1
- [ ] Complete · PR: —

---

### 206. Disk hold of a continuing run

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 2.1. Depends on item 205 (`checkDiskSpace` and the config field).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 2.1
- [ ] Complete · PR: —

---

### 207. Disk hold at `startRun` and its `ls` display

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 3.1. Depends on item 206 (the `disk_low` hold of a continuing run).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 3.1
- [ ] Complete · PR: —

---

### 208. Build-output cleanup function

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 4.1. No code dependency on the earlier items; it follows item 207 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 4.1
- [ ] Complete · PR: —

---

### 209. Cleanup at the timeout, grace-expiry and subprocess-exit end paths

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 5.1. Depends on item 208 (`cleanBuildOutputs`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 5.1
- [ ] Complete · PR: —

---

### 210. Cleanup at the terminate, shutdown and failed-resume end paths

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 6.1. Depends on item 209 (the cleanup wiring at the first end paths).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 6.1
- [ ] Complete · PR: —

---

### 211. ROADMAP grammar

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 7.1. Depends on items 194 (item ids in `parseRoadmap`), 196 and 197 (wave 2 item selection), whose module it edits.

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 7.1
- [ ] Complete · PR: —

---

### 212. Cron pause and cron run state

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 8.1. Depends on item 207 (the run state and phases shown in `cron list`).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 8.1
- [ ] Complete · PR: —

---

### 213. Parking helpers and timer guards

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 9.1, 9.2. No code dependency on the earlier items; it follows item 212 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · tasks 9.1, 9.2
- [ ] Complete · PR: —

---

### 214. Parking with its wake

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 10.1. Depends on item 213 (parking helpers and timer guards).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 10.1
- [ ] Complete · PR: —

---

### 215. The `usage_limit` end when a wake fails

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 11.1. Depends on items 214 (parking with its wake) and 209 (the cleanup at end paths).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 11.1
- [ ] Complete · PR: —

---

### 216. The restart re-arm of a parked session

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 12.1. Depends on item 215 (the `usage_limit` end).

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 12.1
- [ ] Complete · PR: —

---

### 217. Cron guard and `ls` for parked sessions

Read `.kiro/specs/continuous-mode-papercuts-w3/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task 13.1. Depends on item 213 (the `parked_until` meta field); it follows item 216 in build order.

- Spec: `.kiro/specs/continuous-mode-papercuts-w3/` · task 13.1
- [ ] Complete · PR: —

---

## Completed

### 162. Opencode event mapper and fake binary

Read `.kiro/specs/continuous-mode-papercuts-w4/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 1.1, 1.2. Waves 1 to 3 (`continuous-mode-papercuts-w1` to `w3`) merge first; they change the same runner and session files.

- Spec: `.kiro/specs/continuous-mode-papercuts-w4/` · tasks 1.1, 1.2
- [x] Complete · PR: #235

---

### 161. Fix the `cron_state` migration so an existing database gets `last_fired_at`

Read `.kiro/specs/cron-state-migration-fix/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks 1.1 and 1.2. Builds on the merged `src/db.ts`; no other open item is required first.

- Spec: `.kiro/specs/cron-state-migration-fix/` · tasks 1.1, 1.2
- [x] Complete · PR: #232

---

### 151b. getConfig for hot-reload, trigger dispatch on startRun, start-continuous CLI

Depends on: 151a.

Pass the runner `getConfig: () => configHolder.current` instead of the startup `config`
(`src/index.ts:865`) so hot-reloaded repo config applies. Add `trigger: 'cron' | 'cli' | 'retry'`
to `startRun`, to the `Continuous run started` and `next session started` log lines and to the run
DTO. Cron fires pass `cron`, the 151a backoff spawns
pass `retry`, and this item adds the `agent-router start-continuous --repo <owner/repo>`
subcommand (mirror of `stop-continuous`) that starts a stopped run with `trigger: 'cli'`.
The IPC op in `cli-server.ts` finds the repo's cron entry, refuses when the repo is not
`continuous: true` or a run is already running, and calls `startRun(..., 'cli')`.

- Spec: `BACKLOG.md § P2.67b`
- Depends on: 151a

- [x] Complete · PR: #230

---

### 151a. Cron guard re-fire after timeout, runner retry with backoff, notify dependency

`canCronRefire` (`src/cron-guard.ts:8-11`) blocks every later cron fire once the repo's last
terminal session is `failed`, and `notifySessionEnded` (`src/continuous-runner.ts:386`) stops the
chain with `item_failed` on any non-merged end. On 2026-12-11 this skipped 60 consecutive
`edit-director-scheduled` fires (~30 h) after one `timeout_inactivity`. Allow the guard to
re-fire after a `failed` session ended by `timeout_inactivity` or `timeout_max_lifetime`, unless
the last 3 terminal sessions for the repo all failed. Make the runner retry a timeout end on
the same item after a backoff (5, 15, 45 min) and stop with a new `repeated_failure` reason (with
a session-end notification) after 3 consecutive non-merged ends. The backoff
retry calls `_continueRun(repo, { retry: true })`; the `retry: true` flag
skips the `no_progress` check (the timed-out session did not tick its item, so every retry would
stop otherwise). Define the injected `notify: (repo, stopReason, lastSessionId) => void`
dependency: it is called whenever `notifyOnSessionEnd` is set (a top-level config key at the
router level, NOT per-repo; NOT filtered by `shouldNotify`). Later disk-hold and pacing items reuse it.
`items_completed` increments only on `merged` (a later item adds `blocked`). Tier 1: guard cases;
backoff schedule; `repeated_failure` after 3; retry path: timeout then retry spawns, no
`no_progress` stop; `notify` def. Tier 2: a fake agent that idles past a 1-minute inactivity
timeout is retried without CLI input.

- Spec: `BACKLOG.md § P2.67a`
- Depends on: none

- [x] Complete · PR: #229

---

### 150. Resume sessions after a daemon stop; document `OOMPolicy=continue`

An OOM kill of any process in the daemon's cgroup (e.g. a Vitest worker in a session) makes
systemd stop `agent-router.service` (default `OOMPolicy=stop`). The SIGTERM shutdown path
(`src/session-mgr.ts` `shutdown()`, ~line 1634) then writes `status: abandoned`,
`termination_reason: shutdown` to every live session, and the startup scan
`resumeSessions()` (line 1532) only reloads sessions still `active`, so nothing resumes.
In `shutdown()`, leave a session that has a `kiro_session_id` as `status: active` (stamp a new
optional `shutdown_at` in `SessionMeta`) so the existing resume scan reloads it; sessions with
no `kiro_session_id` keep today's `abandoned/shutdown`. `onSessionEnded` must not fire for a
session left resumable. In `README.md`, document the operator step
`sudo systemctl edit agent-router` with `[Service] OOMPolicy=continue`, then
`sudo systemctl daemon-reload && sudo systemctl restart agent-router`. Tier 1: shutdown leaves
resumable sessions `active` with `shutdown_at` and abandons the rest. Tier 2: a daemon stopped
and restarted with a resumable fake session resumes it via `session/load`.

After a successful resume of a session that has `shutdown_at` (i.e. the
OOM-resume path), inject one `router` prompt: *"The daemon restarted while you were working.
Check `git status` in your worktree and continue the current item."* The test-side Tier 2
asserts this prompt arrives without the test injecting one. Add `resume_count` to
`SessionMeta` (initialised to `0` or `undefined`). If `resume_count` is already >= 2, abandon
the session without resuming (write `status: abandoned`, `termination_reason:
terminated_by_restart`); else resume, increment `resume_count`, clear only `shutdown_at`,
inject the prompt, and leave `resume_count` set for the next restart. `resume_count` is never
cleared. Add a Tier 1 case. As a known limit: continuous-run state lives in memory (the `runs`
Map in `src/continuous-runner.ts:97`), so after a restart the resumed session's end has no run
to continue — the chain resumes only at the next cron fire.

- Spec: `BACKLOG.md § P2.64`
- [x] Complete · PR: #227

---

### 149. Reaper uses only registered worktree paths (no name-guessing)

`resolveWorktreePath` (`src/reaper.ts:283-287`) falls back to `discoverWorktree`, which parses
run-directory names such as `20261105-022033-edit-director` as UTC (`Date.UTC`, line 81). When a
prompt names the directory with local time, the parsed time is hours off and the reaper can
match a live session's directory to a finished session and delete it mid-run. `backfill()`
(lines 406-445) makes this worse: it writes the guessed path into `meta.worktree_path`, after
which the reap path treats it as registered. Make `resolveWorktreePath` return `null` (skip)
when `meta.worktree_path` is absent or empty, and change `backfill()` to log candidates
without writing them to meta. Keep `discoverWorktree` and its tests for that audit log. Tier 1:
a terminal session with no `worktree_path` is not reaped; `backfill()` leaves meta unchanged.
Tier 2: a daemon with a finished session lacking `worktree_path` and a live session's run dir
whose name matches the UTC-shifted time does not delete the live dir on a sweep. Sessions that
never called `register_worktree` are now never reaped; that is accepted because 155's disk-hold
and preflight act as the backstop (disk below threshold stops the continuous run, and an
operator monitors). Paths that past `backfill()` runs already guessed and wrote into
`meta.worktree_path` stay trusted after this fix — those are terminal sessions matched long ago,
so the risk is small.

- Spec: `BACKLOG.md § P2.65`
- [x] Complete · PR: #226

---

### 148. Verifier calls `completeSession` on verified-merged open sessions

`verifySession` (`src/verify-session.ts`, built by `createVerifier` at `src/index.ts:699`) writes
`status: completed` and `termination_reason: merged` to session meta and returns, but does not
call `sessionMgr.completeSession`. `completeSession` (`src/session-mgr.ts:1335`) is the only
path that starts the grace timer and fires `onSessionEnded` (`src/index.ts:259`), which drives
the continuous runner's hand-off. If the agent's turn ends before it calls the
`complete_session` MCP tool (it got a nudge at merge time, printed a stopping message and went
idle), the session lingers and the continuous runner stalls until the 60-minute inactivity
timeout or a manual `agent-router complete-session`. Give `createVerifier` a late-bound
`onVerifiedMerged(sessionId)` callback (the verifier is constructed before the session
manager at `src/index.ts:776`, so it cannot take `sessionMgr` directly) that calls
`sessionMgr.completeSession(sessionId, 'merged')` when the session is still registered;
`completeSession` already tolerates verifier-written terminal meta (`verifierWroteTerminal`,
`src/session-mgr.ts:1366`). A `completing` flag is set **before** `await verify()` in
`completeSession` and in the inactivity watchdog path; `onVerifiedMerged` is a no-op when the
flag is set. Tier 1: (a) agent `complete_session` on a merged PR triggers exactly one
`completeSession` and one `onSessionEnd`; (b) an inactivity-path verify sets the flag but
does not call the callback. Tier 2: a fake agent that goes idle after its PR merges without
calling `complete_session` is completed and the continuous runner starts the next session
within the grace period.

- Spec: `BACKLOG.md § P2.66`
- [x] Complete · PR: #225

---

### 147. Add client test outcomes to CI PR report

P2.62 (PR #222) added `Client svelte-check` and `Client unit tests` steps to CI, but the
`Generate Report` step still only inspects `typecheck` and `test` outcomes. When either client
step fails, the PR comment reports success (or omits the failure detail) because
`OVERALL_STATUS` in `ci-report.sh` only considers `--typecheck-outcome` and `--test-outcome`.
This item extends `ci-report.sh` to accept `--svelte-check-outcome` and
`--client-test-outcome` flags, includes those outcomes in the overall-status calculation, and
renders a `## Client svelte-check` or `## Client Tests` failure section in the PR comment when
either step fails. Also updates `ci.yml` to pass the new flags. Tier 1 tests in
`ci-report.test.ts` for all new scenarios.

- Spec: `BACKLOG.md § P2.63`
- [x] Complete · PR: #223

---

### 146. Add client tests and svelte-check to CI

The CI workflow runs `npm run typecheck` (daemon TypeScript) and the Tier 1 + Tier 2
vitest suites, but never runs `npm --prefix client run check` (svelte-check over 39 Svelte
component files) or `npm --prefix client run test` (468 client unit tests across 39 test
files). A broken Svelte component type or a failing client unit test would never surface in
CI — only local development catches these failures today. Adding two steps to `ci.yml`
closes this coverage gap. Pure CI configuration change: no production code, no test code
changes. Follows the pattern of item 106 (PR #181) which added the tier3-pr.yml workflow
to close the tier3 CI gap.

- Spec: `BACKLOG.md § P2.62`
- [x] Complete · PR: #222

---

### 145. Add property tests for overview data-processing pure functions

The pure functions `collectRecentPrs`, `computeSessionsByRepo`, `collectRecentEvents`,
`buildCronSummary`, and `computeHealth` in `src/web-routes.ts` each have unit tests
covering specific example inputs, but none have fast-check property tests. This follows
the pattern of items 114–115 and 119–123 that added property tests for other daemon pure
functions. Properties cover deduplication invariants (`collectRecentPrs`), active-count
accuracy and 10-row cap (`computeSessionsByRepo`), result-count and ordering
(`collectRecentEvents`), length and paused semantics (`buildCronSummary`), and the
health-degraded/healthy invariants (`computeHealth`). All Tier 1 — no fake backends,
no network.

- Spec: `BACKLOG.md § P2.61`
- [x] Complete · PR: #221

### 144. Surface queued tasks in the SPA Overview dashboard

`GET /overview` returns `queue_depth: number` (the count of tasks in the `queued` state)
but the SPA renders this only as a scalar stat card ("Queued Work"). An operator who wonders
"which tasks are waiting?" must query SQLite or the `/v1/tasks?state=queued` endpoint manually.
Adding a compact "Queued Tasks" table follows the exact pattern of `recent_events` (P2.47,
PR #207), `active_sessions_by_repo` (P2.45, PR #205), and `recent_prs` (P2.54, PR #214):
the data is already in the DB; the SPA needs a new conditional section to render it.

- Spec: `BACKLOG.md § P2.60`
- [x] Complete · PR: #220

### 143. Add unit tests for PageLayout component

`PageLayout.svelte` is the only component in `client/src/components/` that has no test
coverage — not in a dedicated `*.test.ts` nor indirectly via any existing test file. After
the P2.56 (Composer/HelpOverlay) and P2.58 (six pill/bubble components) rounds, this is
the last gap. `PageLayout` has two modes (`wide` and `narrow`) with distinct CSS contracts:
wide adds `py-6` vertical padding; narrow omits it to keep the chat composer in view. This
item adds `PageLayout.test.ts` covering both modes, the `data-testid`/`data-width`
attributes, and the critical no-`py-6` invariant for narrow mode.

- Spec: `BACKLOG.md § P2.59`
- [x] Complete · PR: #219

### 142. Add unit tests for MessageBubble, PermissionCard, InternalPill, SystemPill, UnknownPill, and ReconnectPill

Six SPA components (`MessageBubble`, `PermissionCard`, `InternalPill`, `SystemPill`,
`UnknownPill`, `ReconnectPill`) have `data-testid` attributes and documented behaviors but
no dedicated `*.test.ts` files. With the Composer and HelpOverlay test gap closed in
ROADMAP item 140 (PR #216), these six are the remaining untested leaf components in the
chat-view rendering pipeline. This item adds six new test files following the established
`@testing-library/svelte` pattern (`StatusBadge.test.ts`, `Composer.test.ts`).

- Spec: `BACKLOG.md § P2.58`
- [x] Complete · PR: #218

### 141. Annotate BACKLOG.md § P2.55 as done

`BACKLOG.md § P2.55` (Annotate BACKLOG.md § P2.54 as done) was fully implemented and
shipped as ROADMAP item 139 (PR #215), but the BACKLOG.md entry was never annotated with
a DONE marker. This item adds the `✅ DONE (PR #215)` annotation to P2.55 to reflect the
actual shipped state. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.57`
- [x] Complete · PR: #217

### 140. Add unit tests for Composer and HelpOverlay client components

`Composer.svelte` (prompt-injection input bar) and `HelpOverlay.svelte` (keyboard-shortcut
modal) are the only interactive SPA components that lack direct unit tests. The Composer
handles the operator's primary action — injecting a prompt into an active session — with
significant async state logic (sending guard, error-path input retention, disabled state).
The HelpOverlay has three close mechanisms (button, backdrop, Escape key) and is responsible
for keyboard navigation. Both have `data-testid` attributes and documented props but no
`*.test.ts` coverage. This item adds dedicated test files for both, following the existing
`@testing-library/svelte` pattern established by `KillConfirmDialog.test.ts` and
`ChatView.internals.test.ts`.

- Spec: `BACKLOG.md § P2.56`
- [x] Complete · PR: #216

### 139. Annotate BACKLOG.md § P2.54 as done

`BACKLOG.md § P2.54` (Surface `recent_prs` as a compact table in the SPA Overview dashboard)
was fully implemented and shipped as ROADMAP item 138 (PR #214), but the BACKLOG.md entry was
never annotated with a DONE marker. This item adds the `✅ DONE (PR #214)` annotation to P2.54
to reflect the actual shipped state. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.55`
- [x] Complete · PR: #215

### 138. Surface `recent_prs` as a compact table in the SPA Overview dashboard

`GET /overview` returns `recent_prs: OverviewRecentPr[]` (title, repo, url, state,
opened_at) but the SPA renders this data only as a scalar count in the "Recent PRs (24h)"
stat card. The table is never shown. Adding a compact table follows the exact pattern of
`recent_events` (P2.47, PR #207) and `active_sessions_by_repo` (P2.45, PR #205): the data
is already in the API response; the SPA needs a new conditional section to render it. Pure
client-side change — no backend modifications required.

- Spec: `BACKLOG.md § P2.54`
- [x] Complete · PR: #214

### 137. Track `last_fired_at` in `cron_state` and surface it in the Overview dashboard

The `cron_state` table (ROADMAP item 22, PR #62) stores `name`, `paused`, and `updated_at` but
has no record of when a cron last actually fired. The `buildCronSummary` comment in
`src/web-routes.ts` explicitly deferred a schema change for `last_status`. This item adds the
`last_fired_at` column to `cron_state`, calls `db.setLastFiredAt` in `handleCronFire` after a
successful session creation, surfaces the value in `OverviewCronSummary` / `GET /overview`, and
adds a "Last fired" column to the cron summary table in `Overview.svelte`. Pure Tier 1
(db logic, buildCronSummary) + Tier 2 (cron fire → dashboard) + client unit tests.

- Spec: `BACKLOG.md § P2.53`
- [x] Complete · PR: #213

## Completed

### 136. Fix flaky `token-store-startup.test.ts` startup timeout under load

`test/tier2/token-store-startup.test.ts` spawns a real daemon process and polls `/health`
with `waitForReady(port, 15000)`. The per-test vitest timeout is `30000ms`. Under concurrent
load (`maxForks: 3`, ~189 test files) the daemon startup can exceed 15 seconds, causing the
test `'starts successfully in GITHUB_TOKEN fallback mode with credentialMode env'` to fail
intermittently. Fix: increase `waitForReady` default timeout from `15000` to `30000` to match
the vitest test timeout.

- Spec: `BACKLOG.md § P2.52`
- [x] Complete · PR: #212

---

### 135. Annotate BACKLOG.md § P2.36 as done

`BACKLOG.md § P2.36` (Deferred property tests: db.ts, queue.ts, and session-files.ts) was
fully implemented across ROADMAP items 119 (PR #195, queue.ts and session-files.ts property
tests) and 134 (PR #210, db.ts property tests unblocked by the better-sqlite3 v13 upgrade),
but the BACKLOG.md entry was never annotated with a DONE marker. This item adds the
`✅ DONE (PRs #195, #210)` annotation to P2.36 to reflect the actual shipped state.
Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.51`
- [x] Complete · PR: #211

---

### 134. Upgrade better-sqlite3 to v13 and implement deferred db.ts property tests

`better-sqlite3` v13.0.0 (released 2026-07-21) is the first version to run on the N-API,
which removes the GC-finalizer-based destructor race that caused `Statement::~Statement()` →
`RemoveEnvironmentCleanupHook` assertion failures in Node 24 + better-sqlite3 11.x + vitest.
This crash was confirmed in ROADMAP item 120 (PR #196) and has blocked tasks 9.3 and 9.4
(db.ts property tests) since ROADMAP item 119 (PR #195). This item upgrades the dependency,
verifies the crash is resolved, and ships the two deferred property tests: Property 4 (Event
Storage Round-Trip) and Property 8 (Atomic Rate Limit Acquisition), both in
`test/tier1/db.test.ts`.

- Spec: `BACKLOG.md § P2.50`
- [x] Complete · PR: #210

---

### 133. Add auto-refresh to the Sessions list page

The SPA Overview page auto-refreshes every 30 seconds (ROADMAP item 117, PR #193) but the
Sessions list page (`#/sessions`) has no equivalent — it loads once on mount and stays frozen.
An operator watching a repo with an active session must reload the page to see the session's
updated status or to see newly-created sessions. This item adds a 30-second polling interval
to `SessionList.svelte` (matching the Overview's `REFRESH_INTERVAL_MS`), a "Last updated
HH:MM:SS" timestamp footer, and a manual "Refresh" button. Pure client-side change — no
backend modifications required.

- Spec: `BACKLOG.md § P2.49`
- [x] Complete · PR: #209

---

### 132. Add `last_started_at` to Activity by Repo rows in the SPA Overview

The "Activity by Repo" table in the Overview dashboard shows active session count and
24-hour terminal count per repo, but no timestamp. An operator running cron mode has no
way to verify "when was the last agent session for this repo?" without leaving the Overview
page. Adding `last_started_at` to each repo row — the unix-second timestamp of the most
recently created session — lets operators verify cron schedules are firing at a glance: a
stale timestamp is the first signal something is broken. The change adds one field to
`OverviewSessionsByRepo` in `src/web-routes.ts` (updated by `computeSessionsByRepo`),
updates the client DTO in `client/src/lib/types.ts`, and adds a third column to the
"Activity by Repo" table in `Overview.svelte`. Includes Tier 1 (pure function) and client
unit tests.

- Spec: `BACKLOG.md § P2.48`
- [x] Complete · PR: #208

---

### 131. Surface recent webhook events in the SPA Overview dashboard

`GET /overview` surfaces `events_processed_24h` (a scalar count) but gives no detail about
which events were received. An operator wondering "did the webhook for PR #42 arrive?" or
"what type just fired?" must query SQLite manually. This item adds `recent_events` to
`OverviewResponse` in `src/web-routes.ts` (a pure `collectRecentEvents` function over the
existing `events` table, ordered by `received_at DESC`, capped at 10 rows), updates the
client type in `client/src/lib/types.ts`, and renders a "Recent Events" compact table in
`Overview.svelte`. Includes Tier 1 (pure function), Tier 2 (full stack), and client unit
tests.

- Spec: `BACKLOG.md § P2.47`
- [x] Complete · PR: #207

---

### 130. Fix `RepoGroup.svelte` Svelte-state-referenced-locally warnings

`RepoGroup.svelte` initializes `collapsed`, `terminalSessions`, and `terminalTotal` via
`$state(group.*)` — a pattern Svelte 5 flags with four `state_referenced_locally` warnings
because those variables capture the initial prop value but do not update when `group`
changes on auto-refresh. This means newly-completed sessions don't appear in the
`terminalSessions` list, and `terminalTotal` stays stale, until a full page reload. The
fix replaces the `$state(group.*)` initializations with reactive `$derived`-based patterns
that stay in sync with prop updates while still supporting local mutation (`toggleCollapsed`,
`loadMore`). Includes new `RepoGroup` component tests for prop-update reactivity.

- Spec: `BACKLOG.md § P2.46`
- [x] Complete · PR: #206

### 129. Surface `active_sessions_by_repo` in the SPA Overview dashboard

`GET /overview` reports `active_sessions` as a scalar count but gives no per-repo
breakdown. An operator running cron mode across multiple repos cannot tell from the
dashboard which repos have active sessions or recent activity. This item adds
`active_sessions_by_repo` to `OverviewResponse` in `src/web-routes.ts` (a pure
`computeSessionsByRepo` function over the existing `sessionFiles.listSessions()` result,
sorted by active count descending, capped at 10 rows), updates the client type in
`client/src/lib/types.ts`, and renders an "Activity by Repo" compact table in
`Overview.svelte`. Includes Tier 1 (pure function), Tier 2 (full stack), and client
unit tests.

- Spec: `BACKLOG.md § P2.45`
- [x] Complete · PR: #205

---

### 128. Color-highlight task-outcome stat cards in the SPA Overview dashboard

The "Tasks Failed (24h)" and "Tasks Done (24h)" stat cards in the SPA Overview render
the count value in the default text color regardless of outcome. An operator glancing at
the dashboard cannot immediately tell that a non-zero failure count warrants attention
without reading the label carefully. This item adds an optional `highlight` prop to
`StatCard` (`'success' | 'danger'`), then passes it from `Overview.svelte` based on
whether the count is non-zero: red for any failed tasks, green for any succeeded tasks.
Pure client-side change — no backend modifications required.

- Spec: `BACKLOG.md § P2.44`
- [x] Complete · PR: #204

---

### 127. Annotate BACKLOG.md § P2.39 and § P2.40 as done

`BACKLOG.md § P2.39` (Deferred property tests: server.ts and roadmap.ts) was fully
implemented and shipped as ROADMAP item 123 (PR #199), but the BACKLOG.md entry was
never annotated with a DONE marker. `BACKLOG.md § P2.40` (Deferred unit tests: config
error paths, session file edge cases, ACP errors, CLI IPC ops, MCP dispatch, and
pretty-print flag handling) was fully implemented and shipped as ROADMAP item 124
(PR #200), but its BACKLOG.md entry was also never annotated. This item adds the
`✅ DONE (PR #199)` annotation to P2.39 and `✅ DONE (PR #200)` to P2.40 to reflect
the actual shipped state. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.43`
- [x] Complete · PR: #203

---

### 126. Surface `tasks_succeeded_24h` and `tasks_failed_24h` in the SPA Overview dashboard

`GET /overview` surfaces `events_processed_24h` (event pipeline health) and `queue_depth`
(tasks waiting) but has no visibility into recently-completed task outcomes. An operator
wondering "did any tasks finish in the last day?" must query the SQLite `tasks` table
manually. This item adds `tasks_succeeded_24h` and `tasks_failed_24h` to `OverviewResponse`
in `src/web-routes.ts` (backed by `SELECT count(*)` on the `tasks` table filtered by
`state` and `updated_at >= (nowS - 86400) * 1000`), updates the client type in
`client/src/lib/types.ts`, and adds \"Tasks Done (24h)\" and \"Tasks Failed (24h)\" stat cards
to `Overview.svelte`. Includes Tier 1 (handler logic), Tier 2 (DB count), and client unit
tests (stat cards).

- Spec: `BACKLOG.md § P2.42`
- [x] Complete · PR: #202

### 125. Surface `uptime_s` as a stat card and `version` in the SPA Overview dashboard

`GET /overview` already returns `uptime_s: number` and `version: string` and the client
`OverviewResponse` type already declares them, but neither field is rendered in the SPA.
This item adds a formatted "Uptime" stat card to the Overview stat row, extracts a pure
`formatUptime(seconds: number): string` helper with Tier 1 unit tests, and adds the
daemon version to the `PageHeader` subtitle. Pure client-side change — no backend
modifications required.

- Spec: `BACKLOG.md § P2.41`
- [x] Complete · PR: #201

---

### 124. Deferred unit tests: config error paths, session file edge cases, ACP errors, CLI IPC ops, MCP dispatch, and pretty-print flag handling

The agent-router spec (`tasks.md` items `3.6`, `9.5`, `11.11`, `13.6`, `14.6`, `16.2`,
`17.2`, `21.10`) specified eight optional unit test batches deferred when their parent
tasks shipped. Tasks `3.6`, `9.5`, and `13.6` are already covered by existing tests and
need only their checkboxes ticked. The remaining five tasks add new Tier 1 unit tests:
`11.11` (session directory creation failure), `14.6` (ACP protocol version mismatch, spawn
failure, non-zero exit), `16.2` (CLI IPC op dispatch using a stub session manager), `17.2`
(`register_pr`, `session_status`, and `complete_session` MCP tool dispatch), and `21.10`
(edge-case entry types in `prettyPrint`). All tests are Tier 1 — pure logic, no fake
backends, no network.

- Spec: `BACKLOG.md § P2.40`
- [x] Complete · PR: #200

---

### 123. Deferred property tests: server.ts HMAC verification and roadmap.ts parse/round-trip

The agent-router spec (`tasks.md` items `6.4`, `6.5`, `13.4`, `13.5`) specified four optional
property-based tests deferred when their parent tasks shipped. This item delivers fast-check
coverage for `verifySignature` (correctness for valid signatures, rejection for tampered inputs,
and the always-false invariant for non-`sha256=` prefixes), HTTP routing correctness (arbitrary
paths not matching `/webhook` or `/health` return 404), `parseRoadmap` (N checkbox lines produce
exactly N tasks with matching checked/line fields regardless of surrounding prose), and
`markTaskChecked` parse/reconstruct round-trip (marking a task checked updates exactly the target
line without touching others). All tests go into existing Tier 1 test files
(`test/tier1/server.test.ts` and `test/tier1/roadmap.test.ts`), are pure with no I/O, and run at
the default 100 iterations. On completion, ticks `tasks.md` items `6.4`, `6.5`, `13.4`, `13.5`
in `.kiro/specs/agent-router/tasks.md`.

- Spec: `BACKLOG.md § P2.39`
- [x] Complete · PR: #199

---

### 122. Fix stale parent task checkboxes in auth-credential-proxy and browser-test-harness specs

Two DEPRECATED specs have stale top-level task checkboxes: their sub-tasks are all `[x]` but
the parent task lines remained `[ ]`. In `.kiro/specs/auth-credential-proxy/tasks.md`, tasks
`1`, `2`, `6`, `9`, `10`, `16`, `17`, `20`, `22` have all non-optional sub-tasks checked but
the parent is unchecked (the spec is DEPRECATED, marked "Do not queue these tasks"; work
shipped through ROADMAP items 32–41). In `.kiro/specs/browser-test-harness/tasks.md`, tasks
`3`–`15` are unchecked (v1 spec superseded by browser-test-harness-v2; work shipped through
ROADMAP items 14–18). Same stale-checkbox pattern as ROADMAP items 97, 98, 100, 110.
Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.38`
- [x] Complete · PR: #198

---

### 121. Add `events_processed_24h` stat to the SPA Overview dashboard

`GET /overview` surfaces `pending_wakes_count` (deferred wake events) but has no visibility
into recent webhook intake activity. An operator wondering "is the webhook pipeline actually
receiving events?" must query SQLite manually. This item adds `events_processed_24h` to
`OverviewResponse` in `src/web-routes.ts` (backed by a `SELECT count(*)` on the `events`
table for `received_at >= now - 86400 AND processed_at IS NOT NULL`), updates the client
type in `client/src/lib/types.ts`, and adds a "Events (24h)" sixth stat card in
`Overview.svelte`. Includes Tier 1 (handler logic), Tier 2 (DB count), and client unit
tests (stat card).

- Spec: `BACKLOG.md § P2.37`
- [x] Complete · PR: #197

---

### 120. Confirm db.ts property test deferral — crash verified in better-sqlite3 11.10.0

ROADMAP item 119 (PR #195) deferred tasks 9.3 and 9.4 (db.ts property tests) pending
confirmation that the Node 24 + better-sqlite3 native destructor race was fixed in a newer
version. This item investigates whether better-sqlite3 11.10.0 (the version now installed)
resolves the crash, documents the findings, and updates `BACKLOG.md § P2.36` with the
current status.

Investigation finding: the crash (`Statement::~Statement()` → `RemoveEnvironmentCleanupHook`
assertion failure with `env == nullptr`) is **still present** in Node 24.19.0 + better-sqlite3
11.10.0 + vitest 3.2.4 with the `forks` pool. The crash is a race between V8's incremental
GC finalizing prepared Statement objects from closed databases and the Node.js environment
teardown sequence. It occurs non-deterministically (roughly 80% of the time) when a test file
runs 7 or more property tests backed by a SQLite database. All workarounds tried
(module-level database, pre-prepared delete statements, `beforeAll`/`afterAll` scoped
databases, per-test databases with `afterEach` cleanup) were insufficient to prevent the race.

The fix requires one of: (a) a better-sqlite3 release that removes Statement NAPI cleanup
hooks synchronously when `db.close()` is called, rather than relying on GC finalizers; or
(b) vitest providing a synchronous `afterAll` with a guaranteed GC flush before the worker
process exits; or (c) moving to a different SQLite binding that does not use NAPI finalizers
for cleanup.

This item is documentation-only: updated `BACKLOG.md § P2.36` with the investigation
findings and the confirmed-bad version combination. No code changes, no test changes.
Tasks 9.3 and 9.4 remain deferred.

- Spec: `BACKLOG.md § P2.36`
- [x] Complete · PR: #196

---

### 119. Deferred property tests: queue.ts and session-files.ts

The agent-router spec (`tasks.md` items `10.2`, `11.7`, `11.8`, `11.9`, `11.10`)
specified five property-based tests that were deferred when their parent tasks shipped. This
item delivers the fast-check coverage for FIFO ordering in `queue.ts` and session file I/O in
`session-files.ts` (stream entry structure, meta atomic writes, session status transitions, and
prompt log completeness). All tests go into existing Tier 1 test files, are pure with no I/O
beyond a temp directory, and run at the default 100 iterations. On completion, ticks `tasks.md`
items `10.2`, `11.7`, `11.8`, `11.9`, `11.10` in `.kiro/specs/agent-router/tasks.md`.

Note: tasks 9.3 and 9.4 (db.ts property tests) are deferred to a future item — these require
SQLite-backed tests that intermittently crash in the current Node 24 + better-sqlite3 build due
to a native destructor race during test cleanup. The existing unit tests in db.test.ts already
cover event storage round-trip and rate limit acquisition for specific examples; the property
coverage gap remains and is tracked in BACKLOG.md § P2.36 for a future fix.

- Spec: `BACKLOG.md § P2.36`
- [x] Complete · PR: #195

---

### 118. Surface continuous-run state in the SPA Overview dashboard

`continuousRunner.listRuns()` is not wired into `createWebApp → createWebRoutes → GET /overview
→ SPA`. An operator running an overnight continuous ROADMAP loop sees nothing in the dashboard:
they must use `agent-router ls` to check on progress. This item wires the getter through all
three layers, adds `continuous_runs?: ContinuousRunDTO[]` to the `OverviewResponse`, and renders
a "Continuous Runs" table in `Overview.svelte` (only shown when any runs are present, so
deployments without continuous mode are unaffected).

- Spec: `BACKLOG.md § P2.35`
- [x] Complete · PR: #194

---

### 117. Overview auto-refresh and `pending_wakes_count`

The SPA Overview page loads once on mount but never auto-refreshes, so an operator checking
daemon status sees stale data until they reload manually. The `pending_wakes` table
(ROADMAP item 30, P1.9) counts deferred rate-limited wake events but nothing surfaces this
count in the dashboard. This item adds `pending_wakes_count` to `OverviewResponse` in
`src/web-routes.ts` (backed by a `SELECT count(*)` on `pending_wakes`), updates the client
type in `client/src/lib/types.ts`, adds a "Pending Wakes" fifth stat card in
`Overview.svelte`, and adds auto-refresh: a 30-second `setInterval` in `onMount`,
a "last updated" timestamp footer, and a manual "Refresh" button. Includes Tier 1 (handler
logic), Tier 2 (DB count), and client unit tests (stat card, timestamp, refresh button,
interval lifecycle).

- Spec: `BACKLOG.md § P2.34`
- [x] Complete · PR: #193

---

### 116. Surface `token_expiry` in the SPA Overview dashboard

`config.tokenExpiresAt` (set since ROADMAP item 12, PR #52) drives startup + 24 h alerting
via `startTokenExpiryChecker` in `src/token-expiry.ts`, but the SPA Overview dashboard has
no way to surface the condition. An operator whose PAT is expiring in 5 days must check
daemon logs manually. This item adds the optional `token_expiry` field to `OverviewResponse`
in `src/web-routes.ts`, wires a `tokenExpiry` getter through `WebAppDeps` and
`createWebRoutes`, extends the client-owned type in `client/src/lib/types.ts`, and renders an
amber or red banner in `Overview.svelte`. Uses the existing pure functions `computeDaysRemaining`
and `daysToSeverity` from `src/token-expiry.ts`. Includes Tier 1 (pure handler logic) and
Tier 2 (config sets the field) tests.

- Spec: `BACKLOG.md § P2.33`
- [x] Complete · PR: #192

---

### 115. Deferred property tests: prompt composers, config validation, and logger

The agent-router spec (`tasks.md` items `5.2a`–`5.2d`, `3.5`, `4.3`, `4.4`, `4.5`) specified
eight property-based tests that were deferred when their parent tasks shipped. This item delivers
the fast-check coverage for the prompt composers (completeness invariants), config validation
(invalid configs reliably rejected), and the structured logger (entry structure, secret redaction,
level filtering). All tests go into existing Tier 1 test files (`test/tier1/prompt.test.ts`,
`test/tier1/validate-config.test.ts`, `test/tier1/logger.test.ts`), are pure with no I/O, and
run at the default 100 iterations. On completion, ticks `tasks.md` items `5.2a`, `5.2b`, `5.2c`,
`5.2d`, `3.5`, `4.3`, `4.4`, `4.5` in `.kiro/specs/agent-router/tasks.md`.

- Spec: `BACKLOG.md § P2.32`
- [x] Complete · PR: #191

---

### 114. Deferred property tests: wake policy and config ENV: resolution

The agent-router spec (`tasks.md` items `8.4`, `8.5`, `3.4`) specified three property-based
tests that were deferred when their parent tasks shipped. This item delivers the fast-check
coverage for the three core pure functions that form the beginning of every request path:
`filterEventType` (Property 6: event type filtering), `resolvePRNumber` (Property 7: PR number
resolution), and `resolveEnvValues` (Property 1: ENV: value resolution). All tests go into the
existing Tier 1 test files (`test/tier1/router.test.ts` and
`test/tier1/resolve-env-values.test.ts`), are pure with no I/O, and run at the default 100
iterations. On completion, ticks `tasks.md` items `8.4`, `8.5`, and `3.4` in
`.kiro/specs/agent-router/tasks.md`.

- Spec: `BACKLOG.md § P2.31`
- [x] Complete · PR: #190

---

### 113. Surface `restart_required` in the SPA Overview dashboard

`GET /health` already computes and exposes `restart_required` (ROADMAP item 25, PR #65) but
`GET /overview` does not include it, so the SPA Overview page has no way to surface the
condition. When a config hot-reload detects a change to a restart-required field (`port`,
`controlPort`, `bindPublic`, `kiroPath`, `trustedProxy`), the operator has no visual indicator
in the dashboard. This item adds the optional `restart_required` field to `OverviewResponse`
in `src/web-routes.ts`, wires the `restartRequired` getter through `WebAppDeps` and
`createWebRoutes`, extends the client-owned type in `client/src/lib/types.ts`, and renders an
amber banner in `Overview.svelte`. Includes Tier 1 (pure handler logic) and Tier 2 (config
reload sets the field) tests.

- Spec: `BACKLOG.md § P2.30`
- [x] Complete · PR: #188

---

### 112. Annotate BACKLOG.md § P0.3 as done

`BACKLOG.md § P0.3` (README and perf-log updates must precede merge) was partially addressed
by earlier work that documented the ordering convention in `AGENTS.md` (the "Don't merge
before documentation is on the feature branch" rule). The in-repo obligation is fulfilled.
The external dpdk prompt files are managed outside this repository. This item adds the
`✅ DONE` annotation to P0.3 to reflect the actual shipped state. Documentation-only: no
code, no tests.

- Spec: `BACKLOG.md § P2.29`
- [x] Complete · PR: #187

---

### 111. Annotate BACKLOG.md § P2.27 as done

The stale-checkbox fix for `.kiro/specs/agent-router/tasks.md` task 8 was fully implemented
and shipped as ROADMAP item 110 (PR #185), but the corresponding `BACKLOG.md § P2.27` entry
was never marked done. This item adds the `✅ DONE (PR #185)` annotation to P2.27 to reflect
the actual shipped state. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.28`
- [x] Complete · PR: #186

---

### 110. Fix stale agent-router spec parent task checkbox

Tick the non-optional parent task `8` (Wake policy and event routing) in
`.kiro/specs/agent-router/tasks.md` to `[x]`. All non-optional sub-tasks (`8.1`, `8.2`,
`8.3`, `8.6`) are fully implemented; only the optional property tests (`8.4*`, `8.5*`) remain
unchecked, which does not gate the parent. This is the same stale-checkbox pattern fixed in
ROADMAP items 97 (P2.22), 98 (P2.23), and 100 (P2.24). Also adds the BACKLOG.md entry for
this housekeeping item. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.27`
- [x] Complete · PR: #185

---

### 109. Annotate BACKLOG.md § P3.6 as done

The `ClaudeCodeAdapter` was fully implemented and shipped as ROADMAP items 56 and 57
(PRs #105 and #106), but the corresponding `BACKLOG.md § P3.6` entry was never marked
done. This item adds the `✅ DONE (PRs #105, #106)` annotation to P3.6 to reflect
the actual shipped state. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P3.6`
- [x] Complete · PR: #184

---

### 108. Implement real `KiroAdapter.installHooks`

Replace the documentation-only `KiroAdapter.installHooks` stub with a real
implementation that writes (or merges) `~/.kiro/agents/agent-router.json` after each
session is created. The daemon wires `installHooksForSession` into `createSessionManager`
so new sessions automatically get `PostToolUse` (on `@agent-router/merge_pr`) and
`agentStop` hooks pointing at `POST /hooks/event`. `uninstallHooks` removes the managed
entries without disturbing user-defined hooks. This delivers sub-second verification
latency on merge instead of waiting for the next inactivity window.

- Spec: `BACKLOG.md § P2.26`
- [x] Complete · PR: #183

---


## Completed

### 107. Add BACKLOG.md entries for KiroAdapter.installHooks and second-adapter implementation

Add two missing `BACKLOG.md` entries that were specified in the `agent-adapter-completion`
spec (`tasks.md` items `7.1` and `7.2`) but never actually written. `P2.26` captures the
deferred work to implement real `KiroAdapter.installHooks` (writing the Kiro hook-config JSON
for sub-second verification triggers vs the ACP fallback). `P3.6` captures the deferred work
to implement a second `AgentAdapter` (Claude Code or OpenCode) to validate the adapter
abstraction introduced in that spec. Documentation-only: no code, no tests.

- Spec: `.kiro/specs/agent-adapter-completion/` · tasks `7.1`, `7.2`
- [x] Complete · PR: #182

---

### 106. Self-dogfooding: tier3 in CI on PRs against agent-router

Add `.github/workflows/tier3-pr.yml` that runs the partial tier-3 suite on every
`pull_request` targeting `development`. Tests that need a live public webhook URL
(`WEBHOOK_URL`) or a real Kiro CLI (`KIRO_PATH`) — `smoke`, `github-operations`, `e2e-real`
— skip gracefully when those variables are absent. Only `merge-and-verify` runs because it
requires only `GITHUB_TOKEN` + `GITHUB_TEST_REPO`. Reuses the `tier3-integration`
environment and `scripts/ci-report.sh` from the existing nightly workflow. The posted
comment feeds back into any bound agent session, closing the self-correction loop.

- Spec: `BACKLOG.md § P2.9`
- [x] Complete · PR: #181

---

### 105. Annotate BACKLOG.md § P3.1 as done

Update `BACKLOG.md` to add `✅ DONE (PRs #115, #118)` annotation to P3.1
(auth-credential-proxy-v2), which was fully implemented in ROADMAP items 61 and 62
(PRs #115 and #118) but whose BACKLOG entry was never marked done. Documentation-only:
no code, no tests.

- Spec: `BACKLOG.md § P3.1`
- [x] Complete · PR: #180

---

### 104. ROADMAP housekeeping — archive completed items to Completed section

Move all 94 completed items from `## Active Roadmap` to `## Completed`, leaving the Active
Roadmap queue empty and ready for the next unchecked item. Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.25`
- [x] Complete · PR: #179

---

### 103. Cron timer for agent-router — systemd template units and README setup guide

Add `scripts/agent-router-cron@.service` and `scripts/agent-router-cron@.timer` (systemd
templated unit files) for scheduling agent sessions via OS-level cron as an alternative to the
daemon's built-in `cron` config. The service uses `flock -n` (BACKLOG.md § P1.6 lockfile
pattern) to skip if a prior fire is still running. The timer fires daily at 06:00 by default.
Updates README with an "OS-level cron via systemd timer" sub-section under "Cron sessions".
Marks BACKLOG.md § P1.1 and § P1.6 as done.

- Spec: `BACKLOG.md § P1.1`
- [x] Complete · PR: #177

---

### 102. Session cleanup cron — `prune-sessions` CLI subcommand and systemd units

Add `agent-router prune-sessions [--retention-days N] [--dry-run] [--verbose]` subcommand that
queries the daemon's IPC socket for currently-active session IDs (accurate DB-backed list),
falls back to `meta.json` status when the daemon is offline, and removes terminal session
directories older than the retention window. Ships with systemd service + timer unit files in
`scripts/` for automated daily cleanup. Updates README Maintenance section.

- Spec: `BACKLOG.md § P1.4`
- [x] Complete · PR: #176

---

### 101. Log rotation documentation

Document the daemon's logging and log rotation strategy in README.md. The daemon logs
structured NDJSON to stdout, captured by systemd journal in production; journal handles
rotation automatically. Per-session `stream.log` files are scoped to a session lifetime and
cleaned up by the existing session cleanup cron (P1.4). Documents the path for adding
`logrotate` support if file-based `daemon.log` logging is added in the future.
Documentation-only: no code changes, no tests.

- Spec: `BACKLOG.md § P2.6`
- [x] Complete · PR: #175

---

### 100. Fix stale agent-router spec task checkboxes

Tick the 6 non-optional unchecked tasks in `.kiro/specs/agent-router/tasks.md` that are fully
implemented in the codebase but whose checkboxes were never ticked: `8.6`, `14.1b`, `15.5c`,
`16.1b`, `17.1b`, `19.1c`. Also annotate BACKLOG items `P2.1` (shipped as ROADMAP item 19,
PR #59) and `P2.4` (template literal fix — bug was never present in the codebase) as done.
Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.24`
- [x] Complete · PR: #174

---

### 99. Annotate completed BACKLOG items as done

Update `BACKLOG.md` to add `✅ DONE (PR #<n>)` annotations to all items whose ROADMAP entries
have merged but that were never marked done in BACKLOG.md: P1.2 (PR #70), P1.3 (PR #51),
P1.5 (PR #49), P1.7 (PR #60), P1.8 (PR #41), P1.9 (PR #43), P2.0 (PR #52), P2.2 (PR #50),
P2.5 (PR #47), P2.7 (PR #44), P2.8 (PR #46), P2.11 (PR #45), P2.12 (PR #48), P2.13 (PR #37),
P2.14 (PR #85), P2.15 (PR #88), P2.16 (PR #93), P2.17 (PR #94), P2.18 (PR #95), P2.19
(PR #96), P2.21 (PR #168), P3.2 (PR #53). Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P1.2`, `P1.3`, `P1.5`, `P1.7`, `P1.8`, `P1.9`, `P2.0`, `P2.2`, `P2.5`, `P2.7`, `P2.8`, `P2.11`, `P2.12`, `P2.13`, `P2.14`, `P2.15`, `P2.16`, `P2.17`, `P2.18`, `P2.19`, `P2.21`, `P3.2`
- [x] Complete · PR: #173

---

### 98. Fix stale spa-polish spec sub-task checkboxes

Tick the 25 unchecked sub-task checkboxes in `.kiro/specs/spa-polish/tasks.md` that were
left behind when ROADMAP items 87, 88, 89 (PRs #156, #158, #159) merged. All 16 parent
task checkboxes are already `[x]`; only the sub-tasks are stale. Same pattern as P2.22
(item 97). Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.23`
- [x] Complete · PR: #172

---

### 97. Fix stale spec task checkboxes across active specs

Fix unchecked parent task checkboxes in non-deprecated spec `tasks.md` files where all
sub-tasks are done and the corresponding ROADMAP items have merged. Affected specs:
`task-attempt-outcome` (task 11), `web-client` (task 4), `security-isolation-fix` (items
90/91 templates), `agent-process-isolation` (items 83–86 templates), `continuous-mode`
(pre-merge completion checklist). Documentation-only: no code, no tests.

- Spec: `BACKLOG.md § P2.22`
- [x] Complete · PR: #171

---

### 96. Task/attempt/outcome — missing Tier 2 tests (task-lifecycle, cancel-cleanup)

Read `.kiro/specs/task-attempt-outcome/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `11.4` and `11.5`. These two HIGH-9 Tier 2 tests were specified but never
implemented. Task 11.4 adds `test/tier2/task-lifecycle.test.ts` covering the full lifecycle
(queued → running → heartbeat → report_outcome(succeeded) → attempt.ended → task.succeeded,
with hasDiff via WorktreeOps mock). Task 11.5 adds `test/tier2/cancel-cleanup.test.ts`
covering cancel of a running attempt (cancelled_by_api, worktree removed) and cancel of a
non-running task (task.cancelled without attempt.ended).

- Spec: `.kiro/specs/task-attempt-outcome/` · tasks `11.4`, `11.5`
- [x] Complete · PR: #170

---

### 95. Mark BACKLOG.md § P2.20 as complete (server-side waiting-for shipped in PR #100)

Update `BACKLOG.md` to annotate P2.20 as done. The server-side waiting-for computation
(`waitingForFn` → `paginateSessions`) shipped in PR #100 (item 51) alongside the
web-ui-sessions-by-repo backend work, but BACKLOG.md was never updated to reflect that.
This is a documentation-only housekeeping item. Also fixes a pre-existing typecheck failure:
`vitest.config.ts` used `maxWorkers` (not valid in vitest 3.2.4's `ThreadsOptions`);
renamed to `maxThreads`.

- Spec: `BACKLOG.md § P2.20`
- [x] Complete · PR: #169

---

### 94. Fix `buildGitAuthEnv` test isolation

Add an optional `askpassHelperExists?: () => boolean` dep to `AgentServerDeps` and thread it
into `buildGitAuthEnv`. Default is `() => fs.existsSync(ASKPASS_HELPER)` (production behavior
unchanged). Update the failing test to pass `askpassHelperExists: () => false`, and add a
second test for the askpass-present path. Fixes a CI-breaking environment dependency.

- Spec: `BACKLOG.md § P2.21`
- [x] Complete · PR: #168

---

### 93. Continuous mode — CLI surface and remaining tests

Read `.kiro/specs/continuous-mode/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `2.1`, `2.2`, `2.3`, `2.4`, `2.6`, `2.7`. Adds `stop_continuous` CLI
server op, `stop-continuous` CLI subcommand, `ls` display enhancements, and T2-CONT-3/6/7
tests. Depends on item 92.

- Spec: `.kiro/specs/continuous-mode/` · tasks `2.1`–`2.4`, `2.6`, `2.7`
- [x] Complete · PR: #167

---

### 92. Continuous mode — core runner and session-mgr wiring

Read `.kiro/specs/continuous-mode/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1.1`, `1.2`, `1.3`, `1.4`, `1.5`, `1.6`, `1.7`. Adds config fields
(`continuous`, `baseBranch`), the `ContinuousRunner` module, `onSessionEnded` callback to
session-mgr (fires at registry removal, not meta-write), cron handler integration, and
Tier 1 + T2-CONT-1/2 tests.

- Spec: `.kiro/specs/continuous-mode/` · tasks `1.1`–`1.7`
- [x] Complete · PR: #166

---

### 91. Security isolation fix — provisioning (usermod step, iptables chain rename, docs)

Read `.kiro/specs/security-isolation-fix/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `91.1`–`91.8`. Adds `usermod -aG "$WORKER_USER" "$DAEMON_USER"` to
`setup-agent-user.sh`, renames the tinyproxy iptables chain from `TPROXY_SSRF_BLOCK` to
`TINYPROXY_OUT` in the script and docs, and documents the provisioning prerequisites. Depends on
item 90 (merge conflict on `src/index.ts` and `src/isolation-startup.ts`).

- Spec: `.kiro/specs/security-isolation-fix/` · tasks `91.1`–`91.8`
- [x] Complete · PR: #161

---

### 90. Security isolation fix — code (MCP socket fallback, agent-server PAT source, .github fail-closed)

Read `.kiro/specs/security-isolation-fix/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `90.1`–`90.10`. Realigns shipped agent-process-isolation code with the
corrected spec: removes the MCP operator-socket fallback (CRITICAL), sources the agent-server PAT
from `credentialTokenResolver` via the credential token store only (HIGH — `tokens.json` is now
required for `push_branch`/`pr_create`/`pr_view`), and makes the `push_branch` `.github/` guard
fail closed. Adds startup warnings for both missing `agentworker` account (when `useWorkerUid:
true`) and `_fallback` token mode. Depends on items 83–86.

- Spec: `.kiro/specs/security-isolation-fix/` · tasks `90.1`–`90.10`
- [x] Complete · PR: #160

---

### 89. SPA Polish — Overview page, Config cron status, empty states

Read `.kiro/specs/spa-polish/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `12`, `13`, `14`, `15`, `16`. Depends on item 88 (router
overview route and MessageRow must be present).

- Spec: `.kiro/specs/spa-polish/` · tasks `12`, `13`, `14`, `15`, `16`
- [x] Complete · PR: #159

---

### 88. SPA Polish — Header branding, router/overview routing, message grammar

Read `.kiro/specs/spa-polish/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `8`, `9`, `10`, `11`. Depends on item 87 (shared primitives and
CSS tokens must be present).

- Spec: `.kiro/specs/spa-polish/` · tasks `8`, `9`, `10`, `11`
- [x] Complete · PR: #158

---

### 87. SPA Polish — Backend endpoint, shared primitives, layout & overflow

Read `.kiro/specs/spa-polish/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `2`, `3`, `4`, `5`, `6`, `7`.

- Spec: `.kiro/specs/spa-polish/` · tasks `1`, `2`, `3`, `4`, `5`, `6`, `7`
- [x] Complete · PR: #156

---

### 86. Agent process isolation — startup checks, ClaudeCodeAdapter block, Tier 2 tests, docs

Read `.kiro/specs/agent-process-isolation/requirements.md`, `design.md`, and `tasks.md` in
full, then implement tasks `86.1`, `86.2`, `86.3`, `86.4`. Depends on items 83, 84, 85.

- Spec: `.kiro/specs/agent-process-isolation/` · tasks `86.1–86.4`
- [x] Complete · PR: #152

---

### 85. Agent process isolation — MCP changes (remove git_credential, github_forward relay, push_branch)

Read `.kiro/specs/agent-process-isolation/requirements.md`, `design.md`, and `tasks.md` in
full, then implement tasks `85.1`, `85.2`, `85.3`, `85.4`, `85.5`, `85.6`. Depends on item 84
(agent socket and cap_token in place).

- Spec: `.kiro/specs/agent-process-isolation/` · tasks `85.1–85.6`
- [x] Complete · PR: #151

---

### 84. Agent process isolation — config, agent socket, spawn change, cap-token, worktree base

Read `.kiro/specs/agent-process-isolation/requirements.md`, `design.md`, and `tasks.md` in
full, then implement tasks `84.1`, `84.2`, `84.3`, `84.4`, `84.5`, `84.6`, `84.7`, `84.8`.
Depends on item 83 (user, socket dir, worktree dir must exist).

- Spec: `.kiro/specs/agent-process-isolation/` · tasks `84.1–84.8`
- [x] Complete · PR: #150

---

### 83. Agent process isolation — setup script, user, proxy, iptables, rootDir hardening

Read `.kiro/specs/agent-process-isolation/requirements.md`, `design.md`, and `tasks.md` in
full, then implement tasks `83.1`, `83.2`, `83.3`, `83.4`.

- Spec: `.kiro/specs/agent-process-isolation/` · tasks `83.1–83.4`
- [x] Complete · PR: #149

---

### 82. SPA operator restoration — Config view

Read `.kiro/specs/spa-operator-restoration/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `C-1`, `C-2`. Depends on items 80 and 81.

- Spec: `.kiro/specs/spa-operator-restoration/` · tasks `C-1`, `C-2`
- [x] Complete · PR: #147

---

### 81. SPA operator restoration — Session detail: metadata panel, internals toggle, tool truncation, Kill

Read `.kiro/specs/spa-operator-restoration/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `B-1`, `B-2`, `B-3`, `B-4`, `B-5`, `B-6`, `B-7`, `B-8`. Depends on item 80.

- Spec: `.kiro/specs/spa-operator-restoration/` · tasks `B-1`–`B-8`
- [x] Complete · PR: #146

---

### 80. SPA operator restoration — Session list: metadata fields, repo grouping, Config route stub

Read `.kiro/specs/spa-operator-restoration/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `A-1`, `A-2`, `A-3`, `A-4`, `A-5`, `A-6`, `A-7`, `A-8`, `A-9`.

- Spec: `.kiro/specs/spa-operator-restoration/` · tasks `A-1`–`A-9`
- [x] Complete · PR: #145

---

### 79. Wire MCP server into ACP sessions (register_pr, merge_pr, complete_session)

Read `.kiro/specs/mcp-server-wiring/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `2`, `3`, `4`, `5`, `6`, `7`, `7b`, `8`, `9`, `9b`, `10`, `11`.

- Spec: `.kiro/specs/mcp-server-wiring/` · tasks `1`–`11` (including `9b`)
- [x] Complete · PR: #142

---

### 78. SPA overhaul — cutover: migrate / and /ui to the SPA, remove the monolith

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `8`. Depends on item 77.

- Spec: `.kiro/specs/spa-overhaul/` · task `8`
- [x] Complete · PR: #138

---

### 77. SPA overhaul — JSON pivot toggle, polish, accessibility

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `7`. Depends on item 76.

- Spec: `.kiro/specs/spa-overhaul/` · task `7`
- [x] Complete · PR: #137

---

### 76. SPA overhaul — live SSE streaming, streaming states, operator controls

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `6`. Depends on item 75.

- Spec: `.kiro/specs/spa-overhaul/` · task `6`
- [x] Complete · PR: #136

---

### 75. SPA overhaul — core chat view, bubble renderer, all entry kinds

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `5`. Depends on item 74.

- Spec: `.kiro/specs/spa-overhaul/` · task `5`
- [x] Complete · PR: #135

---

### 74. SPA overhaul — mobile-first session list view, single Sessions nav

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `4`. Depends on item 73.

- Spec: `.kiro/specs/spa-overhaul/` · task `4`
- [x] Complete · PR: #134

---

### 73. SPA overhaul — auth flow, typed API client, SSE stream client

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `3`. Depends on item 71.

- Spec: `.kiro/specs/spa-overhaul/` · task `3`
- [x] Complete · PR: #133

---

### 72. SPA overhaul — Hono SPA serving under /app, dev proxy wiring

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `2`. Depends on item 71.

- Spec: `.kiro/specs/spa-overhaul/` · task `2`
- [x] Complete · PR: #132

---

### 71. SPA overhaul — client build infrastructure + history/SSE seam field

Read `.kiro/specs/spa-overhaul/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `1`. First item in the spa-overhaul sequence.

- Spec: `.kiro/specs/spa-overhaul/` · task `1`
- [x] Complete · PR: #131

---

### 70. Task/attempt/outcome — ROADMAP intake adapter + final verification

Read `.kiro/specs/task-attempt-outcome/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `12.1`, `12.2`, `12.3`, `12.4`, `13.1`. Depends on item 69.

- Spec: `.kiro/specs/task-attempt-outcome/` · tasks `12.1`, `12.2`, `12.3`, `12.4`, `13.1`
- [x] Complete · PR: #128

---

### 69. Task/attempt/outcome — /v1 REST + SSE API, restart recovery, daemon wiring

Read `.kiro/specs/task-attempt-outcome/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `9.1`, `9.2`, `10.1`, `10.2`, `10.3`, `10.4`, `10.5`, `11.1`, `11.2`, `11.3`. Depends on item 68.

- Spec: `.kiro/specs/task-attempt-outcome/` · tasks `9.1`, `9.2`, `10.1`, `10.2`, `10.3`, `10.4`, `10.5`, `11.1`, `11.2`, `11.3`
- [x] Complete · PR: #127

---

### 68. Task/attempt/outcome — attempt runner, repo scheduler/breaker, agent outcome channel, transcript retention

Read `.kiro/specs/task-attempt-outcome/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `4.1`, `4.2`, `4.3`, `5.1`, `5.2`, `5.3`, `5.4`, `5.5`, `6.1`, `6.2`, `6.3`, `7.1`, `7.2`, `7.3`, `8.1`, `8.2`, `8.3`. Depends on item 67.

- Spec: `.kiro/specs/task-attempt-outcome/` · tasks `4.1`, `4.2`, `4.3`, `5.1`, `5.2`, `5.3`, `5.4`, `5.5`, `6.1`, `6.2`, `6.3`, `7.1`, `7.2`, `7.3`, `8.1`, `8.2`, `8.3`
- [x] Complete · PR: #126

---

### 67. Task/attempt/outcome — ULID, types, DB tables, task service/state machine

Read `.kiro/specs/task-attempt-outcome/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1.1`, `1.2`, `1.3`, `1.4`, `2.1`, `2.2`, `2.3`, `2.4`, `2.5`, `3.1`, `3.2`, `3.3`.

- Spec: `.kiro/specs/task-attempt-outcome/` · tasks `1.1`, `1.2`, `1.3`, `1.4`, `2.1`, `2.2`, `2.3`, `2.4`, `2.5`, `3.1`, `3.2`, `3.3`
- [x] Complete · PR: #125

---

### 66. Session stream chat — Tier 2 browser tests and regression verification

Read `.kiro/specs/session-stream-chat/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `8`, `9`. Depends on item 65.

- Spec: `.kiro/specs/session-stream-chat/` · tasks `8`, `9`
- [x] Complete · PR: #122

---

### 65. Session stream chat — tool cards, permission/internal rendering, and wiring

Read `.kiro/specs/session-stream-chat/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `5`, `6`, `7`. Depends on item 64.

- Spec: `.kiro/specs/session-stream-chat/` · tasks `5`, `6`, `7`
- [x] Complete · PR: #121

---

### 64. Session stream chat — CSS, markdown renderer, and render context

Read `.kiro/specs/session-stream-chat/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `2`, `3`, `4`. Depends on item 63.

- Spec: `.kiro/specs/session-stream-chat/` · tasks `2`, `3`, `4`
- [x] Complete · PR: #120

---

### 63. Session stream chat — parser, types, and Tier 1 tests

Read `.kiro/specs/session-stream-chat/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `1b`.

- Spec: `.kiro/specs/session-stream-chat/` · tasks `1`, `1b`
- [x] Complete · PR: #119

---

### 62. Auth credential proxy v2 — get_token derives project from session (security fix)

Read `.kiro/specs/auth-credential-proxy-v2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `10.1`, `10.2`, `10.3`, `10.4`, `11`. Depends on item 61.

- Spec: `.kiro/specs/auth-credential-proxy-v2/` · tasks `10.1`, `10.2`, `10.3`, `10.4`, `11`
- [x] Complete · PR: #118

---

### 61. Auth credential proxy v2 — path/repo cross-check security fix

Read `.kiro/specs/auth-credential-proxy-v2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `9.1`, `9.2`, `9.3`, `9.4`.

- Spec: `.kiro/specs/auth-credential-proxy-v2/` · tasks `9.1`, `9.2`, `9.3`, `9.4`
- [x] Complete · PR: #115

---

### 60. Browser test harness v2 — housekeeping (update stale v1 spec headers, record backoff defect note)

Read `.kiro/specs/browser-test-harness-v2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `G2`, `G3`. G2 is documentation-only — add a code comment in `src/web-ui.ts`
near `connectSSE` noting the reset behavior; do NOT change the backoff logic (Req 6.2 requires
fixed 1000ms first retry). Depends on item 59.

- Spec: `.kiro/specs/browser-test-harness-v2/` · tasks `G2`, `G3`
- [x] Complete · PR: #113

---

### 59. Browser test harness v2 — missing tests (Last-Event-ID header, fetch timeout budget, stale test.fail marks)

Read `.kiro/specs/browser-test-harness-v2/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `8.2`, `14.5`, `G4`.

- Spec: `.kiro/specs/browser-test-harness-v2/` · tasks `8.2`, `14.5`, `G4`
- [x] Complete · PR: #112

---

### 58. Web client: SSE anti-buffering headers and initial flush

Read `.kiro/specs/web-client/requirements.md`, `design.md`, and `tasks.md` in full,
then implement task `4.1b`.

- Spec: `.kiro/specs/web-client/` · task `4.1b`
- [x] Complete · PR: #110

Items move here after they merge to `development`.

---

### 57. Claude Code adapter — wiring, hot-reload, and tests

Read `.kiro/specs/claude-code-adapter/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `3`, `4`, `5`, `6`, `7`. Depends on item 56.

- Spec: `.kiro/specs/claude-code-adapter/` · tasks `3`, `4`, `5`, `6`, `7`
- [x] Complete · PR: #106

---

### 56. Claude Code adapter — config schema and adapter file

Read `.kiro/specs/claude-code-adapter/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `2`.

- Spec: `.kiro/specs/claude-code-adapter/` · tasks `1`, `2`
- [x] Complete · PR: #105

---

### 55. Web UI project concept — frontend (UI panel, repo filter, E2E)

Read `.kiro/specs/web-ui-project-concept/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `6`, `7`, `8`. Depends on item 54.

- Spec: `.kiro/specs/web-ui-project-concept/` · tasks `6`, `7`, `8`
- [x] Complete · PR: #104

---

### 54. Web UI project concept — backend (config types, pure logic, tests, API)

Read `.kiro/specs/web-ui-project-concept/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `2`, `3`, `4`, `5`.

- Spec: `.kiro/specs/web-ui-project-concept/` · tasks `1`, `2`, `3`, `4`, `5`
- [x] Complete · PR: #103

---

### 53. Web UI sessions by repo — frontend polish (accessibility, router, verification)

Read `.kiro/specs/web-ui-sessions-by-repo/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `9`, `10`, `11`. Depends on item 52.

- Spec: `.kiro/specs/web-ui-sessions-by-repo/` · tasks `9`, `10`, `11`
- [x] Complete · PR: #102

---

### 52. Web UI sessions by repo — frontend core (CSS, grouped JS, pagination)

Read `.kiro/specs/web-ui-sessions-by-repo/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `6`, `7`, `8`. Depends on item 51.

- Spec: `.kiro/specs/web-ui-sessions-by-repo/` · tasks `6`, `7`, `8`
- [x] Complete · PR: #101

---

### 51. Web UI sessions by repo — backend (utilities + API endpoints)

Read `.kiro/specs/web-ui-sessions-by-repo/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `2`, `3`, `4`, `5`.

- Spec: `.kiro/specs/web-ui-sessions-by-repo/` · tasks `1`, `2`, `3`, `4`, `5`
- [x] Complete · PR: #100

---

### 50. Web UI config view — frontend (nav, rendering, CSS)

Read `.kiro/specs/web-ui-config-view/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `4`, `5`, `6`, `7`. Depends on item 49.

- Spec: `.kiro/specs/web-ui-config-view/` · tasks `4`, `5`, `6`, `7`
- [x] Complete · PR: #99

---

### 49. Web UI config view — backend (helpers + API route)

Read `.kiro/specs/web-ui-config-view/requirements.md`, `design.md`, and `tasks.md` in full,
then implement tasks `1`, `1b`, `2`, `2b`, `3`.

- Spec: `.kiro/specs/web-ui-config-view/` · tasks `1`, `1b`, `2`, `2b`, `3`
- [x] Complete · PR: #97

---

### 48. Session recovery on daemon restart

Implement automatic session recovery in `resumeSessions()` on `SessionManager`: scan for
`status: active` sessions on startup, spawn fresh ACP subprocesses, call `acp.loadSession()`
to resume Kiro context, re-register in the in-memory registry so webhook routing resumes.
Sessions that cannot be resumed are marked `abandoned` with `terminated_by_restart` so the
cron circuit breaker can refire them. Includes `loadSession` ACP method, `kiro_session_id`
persistence, startup wiring, new termination reason union value, and Tier 1 + Tier 2 tests.

- Spec: `.kiro/specs/session-recovery/` · tasks `1`, `2`, `3`, `4`, `5`, `6`, `7`
- [x] Complete · PR: #96

---

### 47. Add deadline to `verify()` call in inactivity timer

Wrap `verify(sessionId)` in `Promise.race([verify(sessionId), timeout(30_000)])` to prevent the
inactivity handler from leaking sessions when the GitHub API hangs.

- Spec: `BACKLOG.md § P2.18`
- [x] Complete · PR: #95

---

### 46. Add `writeWorktreeReapedAt` to `SessionFiles`

Move reaper's direct `meta.json` writes into a new `SessionFiles.writeWorktreeReapedAt()` method
so the atomic-write abstraction is not duplicated.

- Spec: `BACKLOG.md § P2.17`
- [x] Complete · PR: #94

---

### 45. Extract `SessionState` type from `session-mgr.ts`

Replace 4 parallel Maps (`inactivityTimers`, `lifetimeTimers`, `graceTimers`, `completionFlags`)
with a single `Map<sessionId, SessionState>`. Pure refactor — all existing tests must pass.

- Spec: `BACKLOG.md § P2.16`
- [x] Complete · PR: #93

---

### 44. Fix Reaper double-initialization

Refactor `src/index.ts` startup to pass the real reaper instance (not a placeholder stub) to
`createSessionManager`. Add Tier 2 test asserting real reaper shutdown is called.

- Spec: `BACKLOG.md § P2.15`
- [x] Complete · PR: #88

---

### 43. Fix CI `pull_request` trigger to target `development`

Change `pull_request: branches: [main]` → `branches: [development]` in `.github/workflows/ci.yml`
and fix nightly to run against `development`. Unblocks the entire agent CI feedback loop — without
this fix, agents receive zero CI comment feedback on their PRs.

- Spec: `BACKLOG.md § P2.14`
- [x] Complete · PR: #85

---

### 42. Session reaper: automatic disk reclamation

Delete agent working directories (`~/agent-runs/<session>/`) and prune session metadata
(`~/.agent-router/sessions/<uuid>/`) after sessions reach a terminal state. Solves an
immediate disk crisis: 128 unreleased worktrees consuming 65 GB (88% disk) on the VM.

Core design: in-process `src/reaper.ts` wired into the session state machine.
Event-driven deletion fires after a configurable grace period (default 1h) on session
terminal transition. A periodic sweep catches sessions missed during downtime. Worktree
paths registered via new `register_worktree` MCP tool, with timestamp-based discovery
heuristic and startup backfill for legacy sessions. Safety: `isStrictChild` uses
`fs.realpathSync` on both sides; active sessions are never touched.

- Spec: `.kiro/specs/session-reaper/` · tasks `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8`
- [x] Complete · PR: #83

---

### 41. Token_Store startup integration

Wire Token_Store into `src/index.ts` startup: create after config load with `tokensFilePath` and
optional `GITHUB_TOKEN` fallback, register SIGHUP → `tokenStore.reload()`, call
`startWatching()`, pass to SessionManager/createApp/CliServer. FatalError if fallback mode +
`credentialMode: "mcp"`. Add `tokenStore.stopWatching()` to shutdown sequence. Builds on all
prior credential items (34–40).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `23.1`, `23.2`, `24`
- [x] Complete · PR: #80

---

### 40. Webhook token lookup + CLI `tokens status`

Extend webhook handler to use Token_Store reverse lookup (repo → project → PAT) for outgoing API
calls. Add `tokens_status` IPC op to `src/cli-server.ts` with optional `--check` live validation
(GET /user per token, 1h cache). Implement CLI daemon-offline fallback (read tokens.json
directly). Property test for cache validity. Unit tests for output format, cache hit/miss, offline
fallback. Tier 2 tests: correct PAT used for webhook outgoing calls, unknown repo warning.
Builds on item 34 (Token_Store).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `19`, `20.1`, `20.2`, `21`, `22.1`, `22.2`, `22.3`
- [x] Complete · PR: #79

---

### 39. MCP `git_credential` tool + IPC contract tests

Implement `git_credential` MCP tool: validate repo in Bound_Project repos, per-call `get_token`
IPC, return `{ protocol, host, username, password }` in git credential format. Structured logging
with same Property 14 fields. Tier 2 tests: correct credential format returned, unauthorized repo
rejected, token lookup failure returns error. Tier 2 IPC contract tests: `get_session_project`
returns correct data, `get_token` returns token with `expires_at`. Builds on item 38 (shared MCP
infrastructure).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `17.1`, `17.2`, `18`
- [x] Complete · PR: #78

---

### 38. MCP `github_http_forward` tool

Implement the `github_http_forward` MCP tool: per-call `get_token` IPC (not cached — rotation
propagates), inject `Authorization: Bearer <token>` + `User-Agent` + `Accept` headers, forward
to `https://api.github.com`, 30s timeout, return status + headers + body. Structured logging
(Property 14 fields: `tool_name`, `repo`, `project`, `session_id`, `status`, `duration_ms`,
`error_code`). Never log token values. Property test for log entry structure. Tier 2 tests
against fake GitHub server (token injection, response passthrough, timeout, body size, read/write
enforcement). Builds on items 37 (validation + IPC) and 32 (fake GitHub auth).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `16.1`, `16.2`, `16.3`, `16.4`
- [x] Complete · PR: #77

---

### 37. IPC ops + MCP credential bootstrap + request validation

Add `get_session_project` and `get_token` IPC ops to `src/cli-server.ts`. Implement MCP startup
`get_session_project` call with caching and register `github_http_forward` / `git_credential`
tool skeletons. Implement request validators: method (GET/POST/PUT/PATCH/DELETE), path prefix
(GitHub API), body size (10 MB max), repo authorization (write → Bound_Project repos, read →
public or `read_repos`). Property tests (Properties 6, 11, 12, 13) for validators. Unit tests
for edge cases. Tier 2 IPC contract tests. Builds on items 35/36 (session metadata, IPC deps).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `12`, `13`, `14`, `15.1`, `15.2`, `15.3`, `15.4`, `18`
- [x] Complete · PR: #76

---

### 36. Session `read_repos` parsing

Implement YAML frontmatter and explicit-arg `read_repos` parsing in `src/session-mgr.ts`. Store
parsed `read_repos` in session metadata as `bound_project_read_repos`. Tier 1 unit tests for
parsing edge cases (valid/invalid/missing YAML frontmatter, explicit parameter, malformed inputs).
Tier 2 test verifying `read_repos` stored correctly and available via IPC. Builds on item 35
(session metadata fields).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `11.1`, `11.2`, `11.3`, `11.4`
- [x] Complete · PR: #75

---

### 35. Config `credentialMode` + session credential injection

Add `credentialMode: 'env' | 'mcp'` to config with validation. Extend `SessionMeta` with
optional `bound_project`, `bound_project_repos`, `bound_project_read_repos`, `credential_mode`
fields. Extend `SessionHandle` and `createSessionManager` deps to accept `TokenStore` and
`credentialMode`. Implement Bound_Project resolution in `createSession`: resolve repo →
project, inject `GITHUB_TOKEN` for env mode, omit for mcp mode, reject on unknown repo. Tier 1
config tests; Tier 2 session credential tests (env present/absent, bound project metadata,
rejection for unknown repo). Builds on item 34 (Token_Store).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `8`, `9.1`, `9.2`, `10.1`, `10.2`, `10.3`, `10.4`
- [x] Complete · PR: #74

---

### 34. Token_Store factory + lifecycle tests

Implement `createTokenStore` factory in `src/token-store.ts`: load/parse/validate tokens file,
fallback to `GITHUB_TOKEN` env with deprecation warning, `FatalError` when neither available.
Implement `getToken`, `getProject`, `findProjectByRepo`, `getTokenMap`, `reload` (re-read,
re-validate, atomic swap, retain-on-failure), `startWatching` (fs.watch + 30s poll),
`stopWatching`. Property tests for lookups (Properties 4, 5). Unit tests for lifecycle (fallback,
missing file, invalid reload retains old, permissions warning). Tier 2 tests with real filesystem:
write tokens.json, create store, verify lookups; SIGHUP reload; fs.watch automatic reload. Builds
on item 33 (validation functions).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `6.1`, `6.2`, `6.3`, `7`
- [x] Complete · PR: #73

---

### 33. Pure validation functions + property tests

Create `src/token-store.ts` with exported pure validation functions and type definitions:
`isValidProjectName`, `isValidRepoString`, `validateProjectEntry`, `validateRepoUniqueness`,
`parseTokensFile`, `computeReloadDiff`, `evaluateExpiryWarnings`, `serializeTokenMap`. Define
`ProjectEntry`, `TokenMap`, `ReloadDiff`, `ExpiryWarning`, `TokenStore` interfaces. Property
tests: tokens-file round-trip (Property 1), project entry validation (Property 2), repo
uniqueness invariant (Property 3), reload diff correctness (Property 7), project name validation
(Property 9), expiry warning tiers (Property 10). Unit tests for edge cases (invalid JSON,
missing fields, duplicate repos). Builds on item 32 (`Secret` type).

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `3`, `4.1`, `4.2`, `4.3`, `4.4`, `4.5`, `4.6`, `5`
- [x] Complete · PR: #72

---

### 32. Secret type + test harness extensions

Create `src/secret.ts` with a `Secret` wrapper class that prevents raw credential strings from
leaking into logs, JSON output, or string interpolation. Private constructor, `Secret.of(value)`
factory (throws on empty), `reveal()` for controlled access, `toString()`/`toJSON()`/custom
inspect all return `[REDACTED]`. Extend `test/harness/fake-github.ts` with Authorization header
validation (`requireAuthToken`) and canned response support for credential-tool forwarding tests.
Create `test/harness/mock-daemon-socket.ts` simulating `get_session_project` and `get_token` IPC
operations for future MCP credential tool Tier 2 tests. Property tests (fast-check, 100 runs)
for the Secret redaction guarantee; Tier 2 tests for the harness extensions.

- Spec: `.kiro/specs/auth-credential-proxy/` · tasks `1.1`, `1.2`, `1.3`, `2.1`, `2.2`
- [x] Complete · PR: #71

---

### 31. `no_work_available` termination reason

Add `no_work_available` to the closed `termination_reason` union in `src/session-files.ts` so
an agent that finds no actionable roadmap items can exit cleanly via `complete_session` with
this reason. The session ends with `status: "completed"`. Tier 1 test (write + read the new
reason) + Tier 2 test (`complete_session` via IPC with the new reason produces correct meta
state).

- Spec: `BACKLOG.md § P1.2`
- [x] Complete · PR: #70

---

### 30. Rate-limit queues wake delivery instead of dropping events

Stop the per-PR rate limiter from dropping webhook events during its cooldown window. Today
`evaluateWakePolicy` (`src/router.ts`) returns `rate_limited` / `wake: false` when
`tryAcquireWakeSlot` finds a wake happened less than `rateLimit.perPRSeconds` (default 60) ago,
and the event processor (`src/index.ts`) drops the event — so a `check_run.completed` that lands
during the cooldown is lost and the session waits on CI forever (observed: sessions `eedb2b25`,
`6675adac`), which is why agents resort to polling `gh pr checks` against their no-poll contract.
Instead, *defer* a rate-limited event: persist one coalesced pending wake per `(repo, pr)` (newest
payload wins) in a new `pending_wakes` table (`src/db.ts`) with `deferred_until = last_waked_at +
perPRSeconds`, and add a bounded daemon sweeper that injects the deferred wake once the window
elapses (reusing the existing inject path and re-acquiring the slot), then clears the row. Clear a
PR's pending wake on session end; drop cleanly if the session is gone. This is the root-cause fix
that item 23's watchdog only works around. Tier 1 (defer-until + coalescing pure logic) + Tier 2
(an event during the cooldown is delivered after the window; a burst yields exactly one later wake
with the latest payload).

- Spec: `BACKLOG.md § P1.9`
- [x] Complete · PR: #43

---

### 29. Web: SSE hardening for Cloudflare / mobile

Make the live stream survive proxy buffering and mobile network transitions. Server: set
`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, explicit event-stream type,
an initial flush, per-event `id:` and a `retry:` hint; configurable heartbeat
(`src/web-server.ts`/`src/sse-broker.ts`). Client: reconnect on `visibilitychange`/`online`,
resume via `Last-Event-ID` with de-dupe, stop on `session_ended`. Browser tests for reconnect
without duplicates. Builds on items 17/18 reconnect coverage.

- Spec: `.kiro/specs/web-client/` · tasks `4.1`, `4.2`
- [x] Complete · PR: #69

---

### 28. Web: client fetch resilience

Replace the bare `apiFetch` with a wrapper that has a bounded `AbortController` timeout and
retry-with-backoff for network/5xx (not `401`), and add a clear error state with a Retry action
plus an auth-specific message. Transient blips self-heal; mutations are not auto-retried.
Browser tests: fail-then-recover, permanent-fail → Retry, `401` → auth message, hung → timeout.

- Spec: `.kiro/specs/web-client/` · tasks `3.1`
- [x] Complete · PR: #68

---

### 27. Web: one-request session list

Kill the N+1 fan-out that causes most mobile "Load failed". Move the per-session waiting-for
computation server-side so the `/sessions` list response carries status/repo/timestamps/waiting-for
(`src/web-routes.ts`), add bounded pagination (replace `limit=500`, active always shown), and
make the client (`src/web-ui.ts`) render from a single request — deleting `fetchWaitingFor` and
the per-row loop. Tier 2 (list shape + pagination) + browser test (exactly one list request).

- Spec: `.kiro/specs/web-client/` · tasks `2.1`, `2.2`
- [x] Complete · PR: #67

---

### 26. Web: diagnose and reproduce load/SSE failures

Reproduce the "Load failed"/SSE-drop failures under the browser harness with network shaping
(CDP `Network.emulateNetworkConditions`, route delay/abort, offline→online) — desktop-direct vs
mobile/cloudflared-like — and capture a repro matrix. These specs start as expected-fail and
become the regression suite for items 27–29. Depends on the browser harness (items 14–18).

- Spec: `.kiro/specs/web-client/` · tasks `1.1`
- [x] Complete · PR: #66

---

### 25. Restart-required surfacing (env caveat)

Surface changes that a hot-reload cannot apply. Record a `restart_required` condition
(`{ fields, since }`) when a reload sees a restart-required field differ from the startup value;
log `warn` each reload while it persists and expose it on `/health` (item 9) when present.
Document the `EnvironmentFile`/`ENV:` limitation (rotated tokens need a restart) in README.
Builds on item 24. Tier 1 (state logic) + Tier 2 (changed restart-field sets the condition).

- Spec: `.kiro/specs/operator-controls/` · tasks `6.1`
- [x] Complete · PR: #65

---

### 24. Config hot-reload

Pick up `config.json` changes without a restart. Add `src/config-watch.ts` (debounced
`fs.watch` → `loadConfig`, retain-on-invalid) and a pure `classifyConfigChange(old, next)`;
apply reloadable fields (`repos`, `cron`, `rateLimit`, `sessionTimeout`, `defaultGithubToken`,
`allowedEmails`) to running components via a mutable holder + `reconcileCronJobs`, without
touching active sessions. Restart-required fields are left for item 25. Tier 1 (classify,
debounce) + Tier 2 (reload adds repo/cron, rejects invalid, no session dropped).

- Spec: `.kiro/specs/operator-controls/` · tasks `5.1`, `5.2`, `5.3`
- [x] Complete · PR: #64

---

### 23. CI-reconciliation nudge (wake watchdog)

Eliminate the manual "CI is green, proceed" nudging. Add `src/check-watchdog.ts`: on a bounded
interval, for each active session waiting on an open registered PR, poll the PR's check status
and, when checks are terminal and not already nudged, inject a wake via
`sessionMgr.injectPrompt(..., 'router')`. Idempotent on `(pr, head_sha, conclusion)`;
best-effort on GitHub errors. The agent's no-poll contract is preserved (the daemon polls).
Tier 1 (terminal/idempotency) + Tier 2 (one wake on terminal, none while in-progress).

- Spec: `.kiro/specs/operator-controls/` · tasks `4.1`, `4.2`
- [x] Complete · PR: #63

---

### 22. Per-repo cron pause / resume

Add a `cron_state` table (`src/db.ts`) and `agent-router cron list|pause <name>|resume <name>`
(CLI + IPC) so an operator can pause one repo's cron and re-enable it; `setupCronJobs` honors
the persisted state and live `.stop()`/`.start()` the `ScheduledTask`. State survives restarts.
Tier 1 (state default/round-trip) + Tier 2 (paused does not fire, persists, resume re-enables).

- Spec: `.kiro/specs/operator-controls/` · tasks `2.1`, `2.2`
- [x] Complete · PR: #62

---

### 21. Child-environment secret hygiene (env-scrub)

Stop leaking every repo's PAT into every spawned session. Add a pure
`buildChildEnv(parentEnv, overrides, allowlist)` and route the spawn path
(`spawnACPClient`/adapter) through it so the child receives only an allowlist of parent env
(PATH, HOME, `AGENT_ROUTER_*`, optional `config.childEnvAllowlist`) plus the resolved
`GITHUB_TOKEN` — no other `GITHUB_TOKEN_*`/`GITHUB_WEBHOOK_SECRET*`. Defense-in-depth half of
the per-repo-token fix. Tier 1 (allowlist) + Tier 2 (spawned child excludes other secrets).

- Spec: `.kiro/specs/operator-controls/` · tasks `1.1`, `1.2`
- [x] Complete · PR: #61

---

### 20. Git worktrees per session

Add `src/worktree-manager.ts`: ensure a canonical clone per repo under
`~/.agent-router/repos/<owner>/<repo>`, create a session worktree via `git worktree add` (its
own branch off the default branch), and `git worktree remove --force` on any termination.
Replace the per-session `git clone` with a daemon-provided `WORKDIR` pointing at the worktree.
This obsoletes interim collision detection (P0.4) and shares `.git/objects` across runs.
Tier 2-test: two simultaneous sessions on one repo get isolated worktrees and both clean up.

- Spec: `BACKLOG.md § P1.7`
- [x] Complete · PR: #60

---

### 19. Session resumption across daemon restarts

Add `kiro_session_id?: string` to `SessionMeta` (`src/session-files.ts`), persist it to
`meta.json` after ACP `session/create` (`src/session-mgr.ts`), and on daemon startup attempt
ACP `session/load(kiro_session_id)` (already present at `src/acp.ts`) for each session still
marked `active`: keep it active if load succeeds, otherwise mark `terminated_by_restart` (new
closed-union reason). This makes restarts non-destructive and complements item 3's cron guard.
Tier 2-test: spawn, kill the daemon mid-session, restart, assert clean resume-or-terminate.
This is group 3 of the operator-controls spec (it supersedes the standalone `BACKLOG.md § P2.1`).

- Spec: `.kiro/specs/operator-controls/` · tasks `3.1`, `3.2`
- [x] Complete · PR: #59

---

### 18. Browser harness: visibility reconnect and `test:browser` script

Add `visibility-reconnect.spec.ts` using a CDP session and `Page.setWebLifecycleState`
(hidden → active triggers a reconnect with the last event ID; entries appended while hidden
appear on resume; no duplicate IDs). Wire `"test:browser": "npx playwright test"` into
`package.json`, and verify `npm test` (vitest) does not pick up `.spec.ts` files and that no
other test tier or config is modified. Closes out the browser-test-harness spec.

- Spec: `.kiro/specs/browser-test-harness/` · tasks `12.1`, `14.1`
- [x] Complete · PR: #58

---

### 17. Browser harness: reconnect, inject, and kill tests

Add the interactive spec files: `sse-reconnect.spec.ts` (drop via `disconnectAll`, reconnect
with `Last-Event-ID`, no duplicate IDs, no reconnect after `session_ended`, delay reset),
`inject-prompt.spec.ts` and `kill-session.spec.ts` (both `seedSession({ live: true })` with the
`slow-multi-prompt.json` scenario — inject yields a `web_inject` stream entry and clears the
textarea; kill confirms, terminates with `terminated_web`, hides controls). Builds on items
14–16.

- Spec: `.kiro/specs/browser-test-harness/` · tasks `8.1`, `9.1`, `10.1`
- [x] Complete · PR: #57

---

### 16. Browser harness: list, detail, SSE-render, and auth tests

Add the read-path spec files against the fixtures from item 15: `list-view.spec.ts` (status
badges render, no console errors), `detail-view.spec.ts` (row click → hash route, not-found
state, back to list), `sse-render.spec.ts` (appended `stream.log` entries render in ID order,
auto-scroll, `session_ended` hides controls), and `auth-token.spec.ts` (token present when
`bindPublic: false`, absent when `true`). All use `seedSession({ live: false })`.

- Spec: `.kiro/specs/browser-test-harness/` · tasks `5.1`, `6.1`, `7.1`, `13.1`
- [x] Complete · PR: #56

---

### 15. Browser harness: fixtures and server lifecycle

Create `test/browser/fixtures.ts` with the full per-test server lifecycle (tmpdir → session
files → db → logger → token store → SSE broker → FakeKiroBackend → session manager → web app →
`startWebServer` on an ephemeral port), the TCP readiness check, teardown, the `ConsoleCollector`
(console errors, page errors, dialogs), and the `seedSession` helper with its `live: false`
(filesystem-only) and `live: true` (`slow-multi-prompt.json` scenario) modes. The page fixture
must not auto-navigate. Builds on item 14's harness scaffold; unblocks all spec files.

- Spec: `.kiro/specs/browser-test-harness/` · tasks `3.1`
- [x] Complete · PR: #55

---

### 14. Browser harness: module resolution and `disconnectAll`

Stand up the Playwright tier. Install `@playwright/test` as a devDependency, add
`playwright.config.ts` (`testDir: ./test/browser`, `.spec.ts` match, chromium headless,
`workers: CI ? 1 : 4`), and a `test/browser/smoke.spec.ts` that imports `createWebApp` from
`../../src/web-server.js` to prove `.js`→`.ts` resolution under Playwright's loader. Add
`disconnectAll(sessionId)` to the `SSEBroker` interface and `createSSEBroker`
(`src/sse-broker.ts`) — close all clients, clear the poll timer and heartbeat state, write no
`session_ended` event — to enable reconnect testing. Foundation for the harness items that
follow.

- Spec: `.kiro/specs/browser-test-harness/` · tasks `1.1`, `2.1`
- [x] Complete · PR: #54

---

### 13. Prompt-injection input guards

Wrap untrusted-source fields (webhook comment bodies, titles, check-run summaries) in
`<<UNTRUSTED_INPUT>>…<</UNTRUSTED_INPUT>>` markers inside the prompt composers in
`src/prompt.ts`, prepend a preamble instructing the agent to treat delimited content as data
not instructions, and cap each field at 2KB with a truncation marker. Tier 1-test that a large
hostile field is truncated, wrapped, and preceded by the preamble.

- Spec: `BACKLOG.md § P3.2`
- [x] Complete · PR: #53

---

### 12. PAT expiry alerting

Add an optional `token_expires_at` (ISO 8601) config field and a startup + 24h-interval check
that logs `warn` at 14 and 7 days out, `error` at 2 days and after expiry. Document the
rotation procedure in `README.md` on the same branch. Builds on the notification webhook from
item 11 (reuse it to surface the alert). Tier 1-test the days-to-severity mapping as a pure
function.

- Spec: `BACKLOG.md § P2.0`
- [x] Complete · PR: #52

---

### 11. Session-end notification webhook

Add a `notifyOnSessionEnd: { url: string, events: string[] }` config field (`src/config.ts`)
and have the daemon POST `{ session_id, status, termination_reason, prs, started_at,
ended_at }` to the URL when a session ends with a matching termination reason. Best-effort:
log and continue on failure, never block cleanup. Tier 2-test against a mock HTTP server,
asserting the payload and that a failed POST does not stall termination.

- Spec: `BACKLOG.md § P1.3`
- [x] Complete · PR: #51

---

### 10. Track merge timestamp

Add an optional `merged_at?: number` to each `prs[]` entry in `SessionMeta`
(`src/session-files.ts`) and have the auto-completion path (the `merged` termination handler)
set it. Add `agent-router ls --merged` to filter to sessions that shipped a PR. Tier 1-test
the metadata write; Tier 2-test that a synthetic merge populates `merged_at`.

- Spec: `BACKLOG.md § P2.2`
- [x] Complete · PR: #50

---

### 9. `GET /health` endpoint

Add a `GET /health` route to the daemon's HTTP server (`src/server.ts`) returning `200` with
`{ status: "ok", uptime_seconds, active_sessions, db_ok }`, and `503` when the database is
unreachable. The handler is a pure function over injected daemon state so it Tier 1-tests
directly (ok shape, db-down → 503).

- Spec: `BACKLOG.md § P1.5`
- [x] Complete · PR: #49

---

### 8. `tail` renders agent text

Fix the `tail` pretty-printer (`prettyPrint` in `bin/agent-router.ts`) so a plain (non-`--raw`)
tail shows the agent's actual output. Agent message text arrives in the entry's `content`
field, which the current printer renders only for error/stderr entry types while agent
messages fall back to `message`. Render `content` for agent-message entries too. Add Tier 1
tests covering each entry shape (agent message, error, tool call).

- Spec: `BACKLOG.md § P2.12`
- [x] Complete · PR: #48

---

### 7. `kill` subcommand

Add `agent-router kill <session-id> [--reason <reason>]` (`bin/agent-router.ts` + the IPC
handler) that drives the existing terminate flow, defaulting `termination_reason` to
`killed_by_operator` (add it to the closed union in `src/session-files.ts`). Error if the
session is not active. Reuses the prefix resolver from item 6. Add a Tier 2 test that `kill`
ends a live session and writes the reason.

- Spec: `BACKLOG.md § P2.5`
- [x] Complete · PR: #47

---

### 6. Session-id prefix matching and `--full`

Let every CLI subcommand that takes a session-id (`tail`, `terminate`, `complete-session`,
`kill`) accept any unambiguous prefix of the full UUID, erroring with the candidate list on an
ambiguous prefix and erroring on no match. Add `agent-router ls --full` to print untruncated
IDs while keeping the truncated default. Extract a pure `resolveSessionId(prefix, candidates)`
function and Tier 1-test the unique / none / ambiguous cases. Builds on the `ls` flag parsing
from item 5.

- Spec: `BACKLOG.md § P2.8`
- [x] Complete · PR: #46

---

### 5. `ls` pagination

Give `agent-router ls` (`bin/agent-router.ts`, `cmdLs`) a default cap of 20 rows with active
sessions always shown, an `--all` flag to print everything, and a `--limit N` override.
Pure CLI change, no daemon involvement. Add Tier 1 tests for the row-selection logic
(default cap, `--all`, `--limit`, active-always-shown).

- Spec: `BACKLOG.md § P2.11`
- [x] Complete · PR: #45

---

### 4. Reject non-JSON webhooks cleanly

Make the `/webhook` handler in `src/server.ts` reject a request whose `Content-Type` is not
JSON with a `400` before attempting to parse, rather than failing inside `JSON.parse`. The
daemon must stay up. Add a Tier 1 test posting `application/x-www-form-urlencoded` and
asserting a `400` with a clear error body.

- Spec: `BACKLOG.md § P2.7`
- [x] Complete · PR: #44

---

### 3. Allow cron re-fire after an abandoned session

Relax the clean-state guard in the cron-fire handler (`handleCronFire`, `src/index.ts`) so it
permits a last session whose status is `abandoned`, not only `completed`. An `abandoned` status
means the daemon restarted mid-session (operator action), not that the agent failed — so it
must not block the next scheduled run.

- Spec: `BACKLOG.md § P1.8`
- [x] Complete · PR: #41

---

### 2. Idempotent PR registration

Change `registerPR` in `src/db.ts` from a plain `INSERT` to an upsert (`INSERT … ON CONFLICT
(repo, pr_number) DO UPDATE` or `INSERT OR REPLACE`) so a new session can claim a `(repo, pr)`
already held by a completed or dead session. Today the `INSERT` fails the `UNIQUE(repo,
pr_number)` constraint, `meta.json` updates but the SQLite row still points at the old
session, and inbound webhooks route to the void. Add a Tier 1 test (re-register from a second
session wins) and a Tier 2 test (webhook for the PR routes to the new session after
re-registration).

- Spec: `BACKLOG.md § P2.13`
- [x] Complete · PR: #37

---

### 1. Trim environment variable values

Add `.trim()` to resolved environment-variable values in `resolveEnvValues` (`src/config.ts`,
~line 69) so trailing whitespace from a systemd `EnvironmentFile` can no longer silently
corrupt a secret (a trailing newline on `GITHUB_TOKEN` produces opaque 401s). A focused Tier 1
test feeds a value with surrounding whitespace and asserts the resolved value is trimmed. This
is the foundation item — small, self-contained, and proves the self-build loop end to end.

- Spec: `BACKLOG.md § P2.10`
- [x] Complete · PR: #36

---
