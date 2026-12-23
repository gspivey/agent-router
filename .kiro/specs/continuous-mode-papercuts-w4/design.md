# Design Document: Continuous mode papercuts W4 — opencode adapter and pacing gate

## Overview

This wave adds an `opencode` agent adapter and a pacing gate for continuous runs. Eight components, built in this order, each small enough for one pull request:

1. **Event mapper and fake binary (C1)**: `parseOpencodeEvent` in `src/adapters/opencode.ts` and `test/fixtures/fake-opencode.sh`.
2. **Opencode client (C2)**: `buildOpencodeLaunch` in `src/adapters/opencode-launch.ts` and `createOpencodeClient` in `src/adapters/opencode-client.ts`.
3. **Opencode configuration (C3)**: `RepoAdapterConfig` and `validateConfig` in `src/config.ts` accept `opencode`.
4. **Opencode adapter and adapter map (C4)**: `createOpencodeAdapter` in `src/adapters/opencode-adapter.ts`, and `buildAdapterMap` moved to the new `src/adapter-map.ts`.
5. **Adapter in session metadata (C5)**: `SessionMeta.adapter`, written for every session and passed back on resume.
6. **Pacing helpers and config (C6)**: `src/pacing-gate.ts` and the `pacing` block in `validateConfig`.
7. **Pacing hold (C7)**: the `held_pacing` run phase in `src/continuous-runner.ts` and its `ls` display in the new `src/ls-format.ts`, printed by `bin/agent-router.ts`.
8. **Starting sessions (C8)**: the session manager counts a session whose `createSession` has not settled, and `abortStartingSessions` kills its client at daemon shutdown.

### Key Design Decisions

- **The adapter map holds `AgentAdapter` values, so the opencode adapter is an `AgentAdapter`.** `createOpencodeAdapter` returns `{ name: 'opencode', capabilities(), spawn(SpawnOpts), installHooks(), uninstallHooks() }`; `spawn` returns a new `Opencode_Client` per call, because one client holds one session's id and one process group. Rejected: storing a client in the map, because one client cannot serve many sessions and `acpSpawner` calls `adapterForRepo.spawn({...})` (`src/index.ts:839`).
- **`buildAdapterMap` moves to `src/adapter-map.ts`.** `src/index.ts` runs `main()` on import (`src/index.ts:1182`), so no test can import the function, and `test/tier1/adapter-map.test.ts` pastes a copy. The move keeps the signature, the slug key and the `if`/`else if` chain (it is not a `switch`), adds one `else if` for `opencode`, and `src/index.ts` imports the function. Rejected: leaving it in `src/index.ts`, because the new branch would stay untestable.
- **Config problems are rejected in `validateConfig`, never in `buildAdapterMap`.** `buildAdapterMap` also runs inside the `watchConfig` callback (`src/index.ts:1133`), where a throw has no defined outcome; a `validateConfig` throw there reaches the existing handler that logs "retaining previous config" (`src/index.ts:1146`). Rejected: `FatalError` from `buildAdapterMap`.
- **`pacing` is a top-level `AgentRouterConfig` field.** The pacing gate is daemon-wide, not per repo, so it does not belong in `RepoAdapterConfig`. `validateConfig` parses it (unknown keys are dropped otherwise, `src/config.ts:831-848`), and `classifyConfigChange` treats it as reloadable because it is not in `RESTART_REQUIRED_FIELDS`. The runner reads `getConfig().pacing` at call time, so an edit applies at the next check.
- **Usage fractions come from the file, not from wall-clock time.** `Pacing_State` is `{ t, pct_5h, pct_7d }`, the fields the owner's usage watcher already writes. Rejected: cumulative wall-clock time, because nothing records it and the gate could never block.
- **One owner for each check.** `loadPacingState(filePath, nowSec, log)` owns every file-derived problem (unreadable, invalid JSON, wrong field types, stale) and logs the warning; `isPacingBlocked(state, thresholds)` is pure and owns only the threshold comparison. Rejected: splitting staleness across both.
- **The held phase lives in the continuous runner.** A held spawn has no session yet, and `SessionManager` has no phase. `held_pacing` joins `ContinuousRunPhase`; the re-check timer lives in the existing `pendingTimers` map, so `requestStop` and `shutdown()` clear it with the code that exists. Every release calls `_continueRun(repo, { retry: true })`, the same call the backoff retry uses (`src/continuous-runner.ts:178`), so a held run never trips the `no_progress` check.
- **`meta.adapter` is written for every session through a new `adapterNameFor` dependency.** `acpSpawner` returns only an `ACPClient`, so session-mgr cannot learn the adapter name from it. `createSessionManager` gains `adapterNameFor?: (repo: string | undefined) => string`; session-mgr writes its result with `updateMeta` and passes the same name as a new fourth argument `adapterName` to `acpSpawner`, so the stored name and the adapter used cannot differ. Rejected: changing the `acpSpawner` return type, because every test fake of `acpSpawner` would change.
- **Every opencode process runs in the session worktree, taken from `env['WORKDIR']`.** `createSession` passes `process.cwd()` to `newSessionWithPrompt` (`src/session-mgr.ts:1237`) and `loadSession` has no directory at all, while the `acpSpawner` lambda puts the worktree in `env.WORKDIR` (`src/index.ts:813`). `createOpencodeAdapter.spawn` captures it as the client's `workdir` and refuses to spawn without it. Rejected: using the `cwd` argument, because with `bash` and `edit` allowed the agent would edit the daemon's own checkout.
- **`sendPrompt` waits for a running prompt process instead of rejecting.** The first process, started by `newSessionWithPrompt`, runs outside the turn queue, and a webhook prompt that reaches `sendPrompt` during it would otherwise be rejected and then dropped (`src/index.ts:195-206`). Only a second concurrent `sendPrompt` is rejected.
- **`sessionEnded` is tied to `kill()`/`close()`, not to a prompt process.** Rejected: resolving it on process exit, because `monitorSubprocessExit` would mark the session failed after its first turn.
- **One private group-termination helper, used by `kill()`, `close()`, the start timeout and the leftover-group cleanup.** The helper only signals and polls (`SIGTERM`, `SIGKILL`, `ESRCH` check); only `kill()` and `close()` then resolve `sessionEnded`. Reusing `kill()` itself before a `sendPrompt` spawn would resolve `sessionEnded`, so `monitorSubprocessExit` (`src/session-mgr.ts:1014-1062`) would mark a live session `failed` and `notifications` would end.
- **`lastPgid` is cleared as soon as a probe finds the group gone.** A detached child is its own group leader, so its group id is its pid, and a pid can be recycled for another session's opencode group. The client probes the group once when a prompt process exits and clears `lastPgid` on `ESRCH`, and the helper probes before it signals.
- **A prompt process is over at its `exit` event, not `close`.** `close` waits for stdio to end, and a backgrounded descendant that inherited stdout (`hold-group`, `trap-group`) keeps it open for up to 60 seconds. The client reads stdout until it ends or `STDOUT_DRAIN_MS` (200) after `exit`, whichever comes first.
- **A session that is still starting counts as live and is killed at shutdown.** `createSession` awaits `newSessionWithPrompt` before `registry.add` (`src/session-mgr.ts:1236-1266`), and with the gate that wait can last up to `SESSION_START_TIMEOUT_SECONDS` (1800). The session manager keeps a `startingSessions` map for that window: `hasActiveSessionForRepo` counts it, and `abortStartingSessions()` kills its client; `src/index.ts` calls it before `continuousRunner.shutdown()` waits for the in-flight spawn. Rejected: leaving it to `SessionManager.shutdown()`, which walks only the registry and runs after the runner wait.
- **The `useWorkerUid` refusal is repeated at spawn time.** `validateConfig` sees only the new config, but the session manager keeps the `useWorkerUid` it was built with, so a hot reload can leave `useWorkerUid` true at spawn with an `opencode` repo. `refuseWorkerUid` throws in the `acpSpawner` lambda, as the `claude-code` check there does today.

| Component | Requirements | Files |
|---|---|---|
| C1 Event mapper and fake binary | 1 | `src/adapters/opencode.ts` [new], `test/fixtures/fake-opencode.sh` [new] |
| C2 Opencode client | 2 | `src/adapters/opencode-launch.ts` [new], `src/adapters/opencode-client.ts` [new] |
| C3 Opencode configuration | 3 | `src/config.ts` (existing) |
| C4 Opencode adapter and adapter map | 3, 4 | `src/adapters/opencode-adapter.ts` [new], `src/adapter-map.ts` [new], `src/index.ts` (existing) |
| C5 Adapter in session metadata | 4 | `src/session-files.ts`, `src/session-mgr.ts`, `src/index.ts` (existing) |
| C6 Pacing helpers and config | 5 | `src/pacing-gate.ts` [new], `src/config.ts` (existing) |
| C7 Pacing hold | 6 | `src/continuous-runner.ts`, `bin/agent-router.ts` (existing), `src/ls-format.ts` [new] |
| C8 Starting sessions | 8 | `src/session-mgr.ts`, `src/index.ts` (existing) |

Requirement 7 spans every component. Dependencies point backwards only: C2 uses C1; C4 uses C2 and C3; C5 uses C4; C7 uses C6; C8 uses C5.

### Assumptions about existing code

- **A1**: `buildAdapterMap` is `function buildAdapterMap(repos: RepoConfig[], defaultAdapter: AgentAdapter, log: Logger): Map<string, AgentAdapter>` at `src/index.ts:121-140`, unexported, keyed by `${repo.owner}/${repo.name}`; it is called at `src/index.ts:723` and `src/index.ts:1133`. Task 5.2 verifies this before the move.
- **A2**: `ACPClient` has exactly `initialize`, `newSession`, `newSessionWithPrompt`, `loadSession`, `sendPrompt`, `cancel`, `notifications`, `sessionEnded`, `close`, `kill` (`src/acp.ts:31-42`); `McpServerEntry` is `{ name, command, args, env: Array<{ name, value }> }` (`src/acp.ts:20-29`). Task 2.1 verifies this.
- **A3**: `acpSpawner` is typed `(sessionId: string, repo?: string, isolation?: IsolationSpawnInfo) => ACPClient` (`src/session-mgr.ts:472`); the implementation is the lambda at `src/index.ts:803`, which picks `adapterForRepo` at `src/index.ts:831` and calls `adapterForRepo.spawn({...})` at `src/index.ts:839`. Task 6.1 verifies this.
- **A4**: `createSession` calls `sessionFiles.createSession(sessionId, originalPrompt)` at `src/session-mgr.ts:1193`, `updateMeta` at `:1195` and `:1244`, and `acpSpawner(sessionId, repo, {...})` at `:1223`; `resumeSessions` calls `acpSpawner(sessionId, meta.repo, {...})` at `:1683` inside a `try` whose `catch` calls `abandonOnRestart(sessionId)` at `:1740`. Task 6.1 verifies this.
- **A5**: `ContinuousRunPhase` is `'session_active' | 'pending' | 'fetching' | 'spawning'` (`src/continuous-runner.ts:67-71`); `_continueRun(repo, opts: { retry?: boolean })` is at `:183`; its "Collision check" is at `:274` and `state.phase = 'spawning'` at `:281`; `startRun` creates its first session at `:397`; `requestStop` stops at once only for phase `pending` (`:490`). Task 8.1 verifies this.
- **A6**: `translateNotification` (`src/session-mgr.ts:443-463`) sets `type` from `params.type`, `source: 'agent'`, then copies every other `params` key, so `params.source` overrides `agent`.
- **A7**: `validateConfig` parses `repos[i].adapter` at `src/config.ts:319-339`, `useWorkerUid` at `:633-641`, and builds the result at `:831-882`. Task 5.1 verifies this.
- **A8**: the pacing file has numeric `t`, `pct_5h` and `pct_7d` at its top level; it is written outside this repository by the owner's usage watcher, so the Tier 1 tests write their own copy.
- **A9**: `createSession` passes `process.cwd()` as the `cwd` of `newSessionWithPrompt` (`src/session-mgr.ts:1237`), and the `acpSpawner` lambda sets `overrides['WORKDIR']` to the session worktree (`src/index.ts:813`), which reaches `SpawnOpts.env`. Task 3.1 verifies this.
- **A10**: no existing test asserts the old adapter-type message `must be "kiro" or "claude-code"` (`git grep` at `3ca37db` finds it only in `src/config.ts:327`), so changing it (Requirement 3.5) leaves `test/tier1/validate-config.test.ts` passing. Task 5.1 re-checks this.
- **A11**: `AgentAdapter` has `name`, `capabilities()`, `spawn(opts: SpawnOpts)`, `installHooks(opts)` and `uninstallHooks(opts?)` (`src/agent-adapter.ts:71`); `SpawnOpts` has `sessionId` and optional `env`, `useWorkerUid`, `capToken`, `agentSocketPath` (`src/agent-adapter.ts:38`); `AdapterCapabilities` is `{ events, perToolMatching }`. Task 5.2 verifies this.
- **A12**: `createSession` awaits `newSessionWithPrompt` (`src/session-mgr.ts:1236`) before `registry.add(handle)` (`:1266`); `hasActiveSessionForRepo` is `registry.list().some((h) => h.repo === repo)` (`:1644`); `SessionManager.shutdown()` (`:1748`) walks only the registry; the daemon shutdown awaits `state.continuousRunner.shutdown()` (`src/index.ts:463`) before `state.sessionMgr.shutdown()` (`:466`), the forced exit on a second signal calls `state.sessionMgr.shutdown()` (`:377`), and `ContinuousRunner.shutdown()` awaits `inFlightContinuations` (`src/continuous-runner.ts:535`). Task 9.1 verifies the `createSession` and `hasActiveSessionForRepo` facts; task 10.1 verifies the shutdown-sequence facts.

## Architecture

```mermaid
flowchart TD
    CFG["validateConfig: opencode adapter, pacing block"] --> MAP["buildAdapterMap (src/adapter-map.ts)"]
    MAP --> ADP["createOpencodeAdapter -> AgentAdapter 'opencode'"]
    ADP -->|"spawn(SpawnOpts)"| CLI["createOpencodeClient -> ACPClient"]
    CLI -->|"gateCommand + opencode run --format json"| PROC["opencode process group"]
    PROC -->|"JSON lines"| EVT["parseOpencodeEvent -> ACPNotification"]
    EVT --> CLI
    SM["SessionManager.createSession / resumeSessions"] -->|"adapterName"| SPN["acpSpawner lambda: resolveAdapterByName"]
    SPN --> ADP
    SM -->|"updateMeta adapter"| META["meta.json adapter"]
    RUN["ContinuousRunner startRun / _continueRun"] -->|"gate"| PG["loadPacingState + isPacingBlocked"]
    PG -->|"released or opencode repo"| SM
    PG -->|"blocked"| HELD["phase held_pacing, timer 10 min"]
    HELD -->|"_continueRun(repo, retry)"| RUN
```

## Components and Interfaces

### C1. Event mapper and fake binary (Requirements: 1)

`src/adapters/opencode.ts` [new] holds one pure function; `test/fixtures/fake-opencode.sh` [new] is a POSIX shell script.

```typescript
// src/adapters/opencode.ts
export function parseOpencodeEvent(line: string): ACPNotification;
```

Behaviour: `JSON.parse(line)`; a parse failure throws `new SyntaxError('Invalid opencode JSON line')`; a result that is not a plain object (`null`, array, number, string, boolean) throws `new TypeError('opencode event line is not a JSON object')`. Otherwise it returns `{ method: 'session/notification', params }`, with `params` taken from the "Event mapping" table in `requirements.md`. Unknown or missing `type` gives `{ type: 'opencode_unknown', eventType }`. `sessionID` is copied only when it is a string.

`fake-opencode.sh` is POSIX `sh` plus `awk` and a fractional `sleep` (GNU and BSD `sleep` accept `0.02`; POSIX does not require it): `delay` calls `sleep "$FAKE_OPENCODE_DELAY_SECONDS"`, and `garbage` computes its line count with `awk -v d="$FAKE_OPENCODE_DELAY_SECONDS" 'BEGIN { n = int(d / 0.02); if (n < 1) n = 1; print n }'` because shell arithmetic is integer-only. It is run as the gate command, so its arguments are `opencode run --format json --model <M> [--session <S>] -- <prompt>`; it finds `--session` by scanning arguments and ignores the rest. When `FAKE_OPENCODE_PIDFILE` is set, the script writes its own pid (`$$`) to it before producing any output, in every mode, and writes the background child's pid to `FAKE_OPENCODE_CHILD_PIDFILE` when it starts one. It selects behaviour with `FAKE_OPENCODE_MODE`:

| Mode | Output and exit |
|---|---|
| `normal` | `step_start`, `text` ("hello"), `tool_use` (tool `bash`, status `completed`), `step_finish` (reason `stop`), all with `sessionID` `ses_fake1`; exit 0 |
| `delay` | sleep `FAKE_OPENCODE_DELAY_SECONDS` (default 1; `0` allowed), then as `normal` |
| `fail` | one `step_start` without `sessionID`; exit 3 |
| `fail-after-session` | one `step_start` with `sessionID` `ses_fake1`; exit 3 |
| `echo-session` | one `text` event whose text is the `--session` value (or `ses_fake1` when absent) and whose `sessionID` is the same; exit 0 |
| `hold-group` | start `sleep 60 &` in the same process group, write its pid to `FAKE_OPENCODE_CHILD_PIDFILE`, print one `step_start` with `sessionID` `ses_fake1`, then `wait` |
| `trap-group` | as `hold-group`, but the background child runs `trap '' TERM` first, so it survives the `SIGTERM` that ends the script |
| `pwd` | one `text` event whose text is the script's working directory; exit 0 |
| `garbage` | the line `not json` every 20 ms for `FAKE_OPENCODE_DELAY_SECONDS` seconds (the same default 1 as `delay`; the line count is clamped to at least one, so `0` still prints one line), then as `normal` |

### C2. Opencode client (Requirements: 2)

`src/adapters/opencode-launch.ts` [new] builds the process invocation; `src/adapters/opencode-client.ts` [new] runs it.

```typescript
// src/adapters/opencode-launch.ts
export interface OpencodeLaunchInput {
  gateCommand: string[]; model: string; prompt: string; sessionId?: string;
  env: Record<string, string>; mcpServers: McpServerEntry[];
}
export interface OpencodeLaunch { file: string; args: string[]; env: Record<string, string>; }
export function buildOpencodeLaunch(input: OpencodeLaunchInput): OpencodeLaunch;

// src/adapters/opencode-client.ts
export const HEARTBEAT_INTERVAL_SECONDS = 30;
export const HEARTBEAT_SOURCE = 'router';
export const KILL_TIMEOUT_SECONDS = 5;
export const KILL_POLL_INTERVAL_MS = 100;
export const SESSION_START_TIMEOUT_SECONDS = 1800;
export const STDOUT_DRAIN_MS = 200;
export interface OpencodeClientDeps {
  gateCommand: string[]; model: string; env: Record<string, string>; log: Logger;
  workdir: string;               // the session worktree; every prompt process runs here
  heartbeatIntervalMs?: number;  // default HEARTBEAT_INTERVAL_SECONDS * 1000; tests shorten it
  killTimeoutMs?: number;        // default KILL_TIMEOUT_SECONDS * 1000; tests shorten it
  sessionStartTimeoutMs?: number; // default SESSION_START_TIMEOUT_SECONDS * 1000; tests shorten it
}
export function createOpencodeClient(deps: OpencodeClientDeps): ACPClient;
```

`buildOpencodeLaunch` follows "Command line and environment" in `requirements.md`: `file` is `gateCommand[0]`, `args` is `[...gateCommand.slice(1), 'opencode', 'run', '--format', 'json', '--model', model, ...(sessionId ? ['--session', sessionId] : []), '--', prompt]`, and `env` is `{ ...input.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, mcp? }) }`. Each `McpServerEntry` becomes `mcp[name] = { type: 'local', command: [command, ...args], environment: <env pairs as a record>, enabled: true }`. `--auto` is never in `args`.

`createOpencodeClient` keeps five private values: `sessionId`, `mcpServers`, the running child (`ChildProcess | undefined`, stored with a promise that settles on the child's `exit` event once its stdout has ended or `STDOUT_DRAIN_MS` (200) have passed, whichever comes first; it does not wait for `close`), `lastPgid`, the process group id of the most recent child, or `undefined`, and `closed`, a boolean set by `kill()` and `close()`. When a prompt process exits the client probes its group once with `process.kill(-pgid, 0)` and sets `lastPgid` to `undefined` when the probe throws `ESRCH`; the helper below does the same on every probe. The child's `error` event always has a listener (without one, a missing gate binary would crash the daemon); a child with no `pid` has no group and is never signalled. Each prompt starts one detached child with `child_process.spawn` (the launch `file` and `args`, and options `cwd: deps.workdir`, `env`, `detached: true`, `stdio: ['ignore', 'pipe', 'pipe']`) and reads stdout with `readline`; stderr lines go to `log.debug`. Every stdout line goes through `parseOpencodeEvent`; the first string `params.sessionID` seen sets `sessionId`. A small async queue (an array plus one pending resolver) backs `notifications`. Each ACPClient member behaves as follows:

| Member | Opencode behaviour |
|---|---|
| `initialize()` | resolves at once; nothing is spawned |
| `newSession(cwd, mcpServers?)` | rejects `opencode adapter does not support newSession; use newSessionWithPrompt` (nothing in `src` calls it) |
| `newSessionWithPrompt(cwd, prompt, mcpServers?)` | ignores its `cwd` argument (the daemon's directory) and stores `mcpServers`; first calls `terminateGroup` on a leftover group of an earlier process, then spawns the first process in `workdir` without `--session`; resolves with the first `sessionID` seen; the process keeps running and its events keep flowing to `notifications`; rejects `opencode process exited before reporting a sessionID` if it exits first, `opencode process could not be started: <message>` on a spawn error, `opencode reported no sessionID within 1800 seconds` after `sessionStartTimeoutMs` (terminating the group with `terminateGroup`), and `opencode client killed before a sessionID was reported` when `kill()` or `close()` runs meanwhile. `session-mgr` stores the result as `kiro_session_id` |
| `loadSession(id, mcpServers?)` | stores `id` and `mcpServers`; spawns nothing; resolves |
| `sendPrompt(prompt)` | rejects `opencode client has no session` without an id and `opencode prompt already running` when an earlier `sendPrompt` is waiting or running; rejects `opencode client closed` and spawns nothing when `closed` is set; otherwise waits for a running child (including the first process) to exit and then spawns with `--session <id>`; the failure of the process it waited on never rejects the waiting `sendPrompt`, which then spawns its own process (Requirement 2.17), unless `kill()` or `close()` is called while it waits — the waiting `sendPrompt` then rejects `opencode client closed` and spawns nothing, and a `sendPrompt` running when `kill()` or `close()` arrives resolves (Requirement 2.24); resolves on its own process's exit code 0, rejects `opencode process exited unexpectedly` when that process exits with a non-zero code or is ended by a signal unless `cancel()` or `kill()` was called, and `opencode process could not be started: <message>` on a spawn error |
| `cancel()` | `process.kill(-pid, 'SIGTERM')` on the running child's group; does nothing with no child; the pending `sendPrompt` then resolves, or the pending `newSessionWithPrompt` rejects `opencode process exited before reporting a sessionID` while it is still waiting for a `sessionID` (Requirement 2.12) |
| `notifications` | the queue above; ends when `sessionEnded` resolves |
| `sessionEnded` | a promise resolved only by `kill()` or `close()`; a prompt process exit never resolves it |
| `close()` | same as `kill()` (sets `closed` first, then group termination, then resolves `sessionEnded`) |
| `kill()` | runs the private group-termination helper on the running child's group, or on `lastPgid` when no child runs and it is set; it sets `closed` and records that a kill was requested first, before any `await` and before the helper sends a signal, then runs the helper, then resolves `sessionEnded`; with no live group it resolves at once |

The private helper `terminateGroup(pgid)` probes `process.kill(-pgid, 0)` first (an `ESRCH` clears `lastPgid` and returns), then sends `process.kill(-pgid, 'SIGTERM')`; after `killTimeoutMs`, while `process.kill(-pgid, 0)` still succeeds (the group, not only the leader, is alive), it sends `process.kill(-pgid, 'SIGKILL')`; it polls every `KILL_POLL_INTERVAL_MS` and returns once the probe throws `ESRCH`, or after a further `killTimeoutMs` with `log.error` if a member survives `SIGKILL` (for example in uninterruptible sleep), so `terminateSession` (`src/session-mgr.ts:1546`) cannot hang. It never touches `sessionEnded`, `notifications` or `closed`. `kill()` and `close()` set `closed` before they call it, so a `sendPrompt` that an exit of the old process wakes while the helper is still polling already sees `closed` and rejects `opencode client closed` without spawning, and a pending `newSessionWithPrompt` that the same exit wakes rejects `opencode client killed before a sessionID was reported` (the recorded kill request wins over `opencode process exited before reporting a sessionID`); they then resolve `sessionEnded`; the start timeout and the leftover-group cleanup call it and do not.

The permission map allows `external_directory` and denies `doom_loop` along with the other tools of `requirements.md`. The heartbeat timer runs while a child runs: it is restarted by every stdout line that parses as an event (an unparseable line does not restart it) and, on expiry, pushes `{ method: 'session/notification', params: { type: 'heartbeat', source: 'router' } }` and restarts. A stdout line that makes `parseOpencodeEvent` throw gets `log.warn('opencode stdout line not parseable', { error })` and an `opencode_unparsed` notification, and reading continues. When a prompt process exits with a non-zero code or is ended by a signal, the client logs `log.warn('opencode process exited non-zero', { code, signal })` and pushes `{ method: 'session/notification', params: { type: 'opencode_exit', code, signal } }` (`code` is `null` for a signal end), whether or not a `sendPrompt` is waiting, and also rejects the pending `sendPrompt` (unless `cancel()` or `kill()` was called) or the pending `newSessionWithPrompt` (before a `sessionID`). The rejection of the pending `sendPrompt` applies to the process `sendPrompt` spawned itself: a `sendPrompt` waiting behind a process it did not start (the first process) is never rejected by that process's failure — it then spawns its own `--session` process (Requirement 2.17). When `closed` is set the waiting `sendPrompt` instead rejects `opencode client closed` and spawns nothing, a `sendPrompt` running when `kill()` or `close()` arrives resolves, and any later `sendPrompt` rejects `opencode client closed` (Requirement 2.24). On a spawn `error` it logs `log.warn('opencode process could not be started', { error })`, pushes `{ type: 'opencode_spawn_failed', error }`, and rejects the pending call with the message of Requirement 2.19. Before each spawn the client calls `terminateGroup(lastPgid)` when `lastPgid` is set (not `kill()`, which would resolve `sessionEnded` and make `monitorSubprocessExit` mark the live session failed), because a leftover member (for example a backgrounded `bash` command) would keep the gate's `flock` descriptor and block the next process. `shortcut: the async queue is hand-rolled and unbounded, replace it with the queue in src/acp.ts if that is exported later.`

### C3. Opencode configuration (Requirements: 3)

`src/config.ts` (existing).

```typescript
export interface RepoAdapterConfig {
  type: 'kiro' | 'claude-code' | 'opencode';
  model?: string;          // required when type is 'opencode'
  gateCommand?: string[];  // required when type is 'opencode'
}
```

In `validateConfig`, the `adapter.type` check accepts three values with the message in Requirement 3.5; for `opencode` it requires `model` and `gateCommand` with the messages in Requirements 3.2 and 3.3; and after both `repos` and `useWorkerUid` are parsed it throws the Requirement 3.4 message for the first `opencode` repo when `useWorkerUid` is `true`. `entry.adapter` for `opencode` is `{ type, model, gateCommand }`.

### C4. Opencode adapter and adapter map (Requirements: 3, 4)

```typescript
// src/adapters/opencode-adapter.ts
export interface OpencodeAdapterDeps { log: Logger; model: string; gateCommand: string[]; }
export function createOpencodeAdapter(deps: OpencodeAdapterDeps): AgentAdapter;

// src/adapter-map.ts
export function buildAdapterMap(repos: RepoConfig[], defaultAdapter: AgentAdapter, log: Logger): Map<string, AgentAdapter>;
export function resolveAdapterByName(
  adapterName: string, repoAdapter: AgentAdapter | undefined, defaultAdapter: AgentAdapter, log: Logger, sessionId: string,
): AgentAdapter;
export function refuseWorkerUid(adapter: AgentAdapter, useWorkerUid: boolean, repo: string | undefined, log: Logger): void;
```

`createOpencodeAdapter` returns `name: 'opencode'`, `capabilities()` of `{ events: [], perToolMatching: false }`, a `spawn(opts)` that returns `createOpencodeClient({ gateCommand, model, env: opts.env ?? {}, workdir, log })` with `workdir` taken from `opts.env['WORKDIR']` (it throws `Error('opencode adapter requires WORKDIR in the spawn environment')` when that is absent or empty), and no-op `installHooks` and `uninstallHooks` (the first logs that hooks are not supported). `buildAdapterMap` keeps today's two branches and adds `else if (repo.adapter.type === 'opencode') adapters.set(slug, createOpencodeAdapter({ log, model: repo.adapter.model!, gateCommand: repo.adapter.gateCommand! }))`; the non-null assertions are safe because `validateConfig` already required both fields. `resolveAdapterByName`:

| Name | Result |
|---|---|
| equals `repoAdapter?.name` | `repoAdapter` |
| `kiro` | `defaultAdapter` (built from `kiroPath`) |
| `claude-code` | `createClaudeCodeAdapter({ log })` (default model); when `repoAdapter?.name` is not `claude-code`, first `log.warn('resumed claude-code session rebuilt with the default model', { sessionId })` |
| anything else, including `opencode` when the repo no longer selects it | throws `Error('adapter "<name>" cannot be rebuilt')` |

`refuseWorkerUid` returns when `useWorkerUid` is false or `adapter.name` is neither `claude-code` nor `opencode`; otherwise it logs `useWorkerUid not supported for <name> adapter — refusing session` with `{ repo }` through `log.error` and throws `Error('useWorkerUid not supported for <name> adapter')`; for `claude-code` this is the check that `src/index.ts:832-838` makes today, moved unchanged, and for `opencode` it covers a hot reload that sets `useWorkerUid` false in the file while the session manager still runs with `true` (the session manager and the lambda keep the value they were built with). `src/index.ts` imports `buildAdapterMap` and `refuseWorkerUid` instead of defining them, calls `refuseWorkerUid(adapterForRepo, useWorker, repo, log)` where the inline `claude-code` check is, and drops its imports of `RepoConfig`, `AgentAdapter` and `createClaudeCodeAdapter`, which only `buildAdapterMap` used.

### C5. Adapter in session metadata (Requirements: 4)

```typescript
// src/session-files.ts: SessionMeta gains
adapter?: string;   // Adapter_Name of the adapter that spawned the session

// src/session-mgr.ts: createSessionManager deps
acpSpawner: (sessionId: string, repo?: string, isolation?: IsolationSpawnInfo, adapterName?: string) => ACPClient;
adapterNameFor?: (repo: string | undefined) => string;
```

`createSession`: after `sessionFiles.createSession` and the `updateMeta` call at `:1195`, and before `acpSpawner` (the `updateMeta` of `kiro_session_id` at `:1244` comes after it and is unchanged), `const adapterName = adapterNameFor?.(repo)`; when defined, `sessionFiles.updateMeta(sessionId, { adapter: adapterName })`; then `acpSpawner(sessionId, repo, {...}, adapterName)`. `resumeSessions`: `acpSpawner(sessionId, meta.repo, {...}, meta.adapter)`. In `src/index.ts`: `adapterNameFor: (repo) => (repo ? adapterMapHolder.current.get(repo) ?? adapter : adapter).name`, and in the lambda `const adapterForRepo = adapterName !== undefined ? resolveAdapterByName(adapterName, repo ? adapterMapHolder.current.get(repo) : undefined, adapter, log, sessionId) : <the existing repo lookup>`. A throw from `resolveAdapterByName` reaches the `catch` in `resumeSessions`, which calls `abandonOnRestart`: the session is marked `abandoned` with `termination_reason` `terminated_by_restart`, files stay, nothing is removed.

### C6. Pacing helpers and config (Requirements: 5)

```typescript
// src/pacing-gate.ts
export const DEFAULT_PACING_THRESHOLD = 0.9;
export const PACING_FILE_MAX_AGE_SECONDS = 1800;
export const PACING_FUTURE_TOLERANCE_SECONDS = 60;
export interface PacingState { t: number; pct_5h: number; pct_7d: number; }
export interface PacingThresholds { pauseAt5h: number; pauseAt7d: number; }
export type PacingDecision = 'blocked' | 'released';
export function loadPacingState(filePath: string, nowSec: number, log: Logger): PacingState | null;
export function isPacingBlocked(state: PacingState | null, thresholds: PacingThresholds): PacingDecision;

// src/config.ts
export interface PacingConfig { pacingFilePath: string; pauseAt5h: number; pauseAt7d: number; }
// AgentRouterConfig gains: pacing?: PacingConfig;
```

`loadPacingState` reads with `fs.readFileSync`, parses, checks that `t`, `pct_5h` and `pct_7d` are finite numbers, that `t - nowSec <= PACING_FUTURE_TOLERANCE_SECONDS` and that `nowSec - t <= PACING_FILE_MAX_AGE_SECONDS`, so a `t` written as a fractional `time.time()` value within the current second, or up to 60 seconds of clock skew, still counts as fresh; each failure logs its warning from Requirement 5 with `log.warn(<message>, { path })` and returns `null`. It never throws. `isPacingBlocked` returns `'blocked'` iff `state !== null && (state.pct_5h >= thresholds.pauseAt5h || state.pct_7d >= thresholds.pauseAt7d)`. `validateConfig` parses `pacing` after `roadmap` (`src/config.ts:616-631`) and sets `result.pacing` only when the block is present.

### C7. Pacing hold (Requirements: 6)

`src/continuous-runner.ts` and `bin/agent-router.ts` (existing).

```typescript
// src/continuous-runner.ts
export const PACING_CHECK_INTERVAL_MINUTES = 10;
export type ContinuousRunPhase = ... | 'held_pacing';   // existing union plus one value
// ContinuousRunDTO gains: phase?: 'held_pacing';
```

Two private helpers: `_pacingBlocked(repo: string): boolean` finds the repo in `getConfig().repos` on every call (a cron entry registered at startup passes the startup config to `startRun`, `src/index.ts:243`, so its `repoConfig` argument can be stale) and returns `false` when `getConfig().pacing` is absent or that repo's `adapter?.type === 'opencode'`, else `isPacingBlocked(loadPacingState(pacing.pacingFilePath, Math.floor(Date.now() / 1000), log), pacing) === 'blocked'`; and `_holdForPacing(repo, state)` sets `state.phase = 'held_pacing'`, logs `Continuous runner: spawn held by pacing gate`, and stores `setTimeout(() => { void _continueRun(repo, { retry: true }); }, PACING_CHECK_INTERVAL_MINUTES * 60_000)` in `pendingTimers`. The gate runs in two places: in `_continueRun` after the collision check and before `state.phase = 'spawning'`, and in `startRun` after `runs.set(repo, state)` and before its `createSession`; on `blocked` each calls `_holdForPacing` and returns (`startRun` returns normally, the run stays `running`). A re-check re-enters `_continueRun`, which sets `phase = 'fetching'`, refetches the ROADMAP, and either spawns or holds again; `retry: true` skips the `no_progress` check. `requestStop` clears the timer and stops at once when `state.phase === 'pending' || state.phase === 'held_pacing'`, with `_stopRun(repo, 'operator_request')`. `listRuns` sets `dto.phase = 'held_pacing'` only when `state.status === 'running' && state.phase === 'held_pacing'`, because `_stopRun` does not reset `phase` and a run stopped while held would otherwise keep reporting it. `shutdown()` already clears every `pendingTimers` entry. Runs are in memory only, so a daemon restart drops a held run (Requirement 6.10). The gate is not wired into CLI `new_session`, one-shot cron fires or webhook sessions (Requirement 6.9).

`src/ls-format.ts` [new] exports `formatContinuousRunLine(run: ContinuousRunLine): string` and `formatTime(unixSeconds: number): string`, moved out of `renderContinuousRuns` and `formatTime` in `bin/agent-router.ts` (`:360-400`), because `bin/agent-router.ts` calls `main()` on import (`:1253`) and a test cannot import it; `src/ls-pagination.ts` is the existing example of the same split. The stop-reason label is ``run.stop_reason !== undefined ? `  ${run.stop_reason}` : run.phase === 'held_pacing' ? '  held_pacing' : ''``, so a held run prints `RUNNING` with `held_pacing` in the stop-reason column. `bin/agent-router.ts` keeps `ContinuousRunDTOLike` (gaining `phase?: string`), imports the two functions, and writes `formatContinuousRunLine(run)` for each run. `ContinuousRunLine` is `{ repo: string; status: 'running' | 'stopped'; phase?: string; stop_reason?: string; items_completed: number; current_session_id: string | null; started_at: number; stopped_at?: number }`.

### C8. Starting sessions (Requirements: 8)

`src/session-mgr.ts`, `src/continuous-runner.ts` and `src/index.ts` (existing).

```typescript
// src/session-mgr.ts: SessionManager gains
abortStartingSessions(): Promise<void>;
// src/continuous-runner.ts: ContinuousRunner gains
beginShutdown(): void;
```

`createSessionManager` keeps `startingSessions: Map<string, { repo: string | undefined; acp: ACPClient; aborted?: boolean }>`. In `createSession`, the entry is added right after `acpSpawner(...)` returns (`src/session-mgr.ts:1223`) and deleted in a `finally` that wraps everything from that call through `registry.add(handle)` (`:1266`), so it is gone whether `createSession` resolves or rejects, and the session is in the registry by then when it resolves. `hasActiveSessionForRepo` (`src/session-mgr.ts:1644`) returns `true` when the registry or `startingSessions` holds the repo, so a one-shot cron fire (`src/index.ts:268`) or a CLI `new_session` during the start window does not create a second session for the repo. `abortStartingSessions()` copies the map, and for each entry marks it `aborted` before calling `acp.kill()` (a rejection is logged, never thrown), then appends a `session_ended` entry with reason `shutdown` before the terminal meta, writes `sessionFiles.updateMeta(sessionId, { status: 'abandoned', completed_at, termination_reason: 'shutdown' })`, and calls `markTerminalAndNotifyReaper(sessionId)` (`src/session-mgr.ts:789`, which records `terminal_at`, sends the reaper notice and runs `cleanupIsolationState`) and `removeSessionWorktree(sessionId)` (`:704`); all of it in a `try` (a throw is logged). Killing the client makes the pending `newSessionWithPrompt` reject, so `createSession` rejects and its `finally` removes the entry. If `newSessionWithPrompt` resolves just before `abortStartingSessions()` marks the entry `aborted`, `createSession` re-checks the entry's `aborted` flag after the wait and before `registry.add(handle)` (`:1266`) and throws when it is set, so the session is never registered and `abortStartingSessions` stays the only writer for it; the thrown rejection takes the `catch` path above, which skips every write because the entry is already `aborted`. Any rejection between `acpSpawner` returning and `registry.add` is a start failure, whatever the adapter — `acpSpawner` threw (the opencode adapter's `spawn` without `WORKDIR`, Requirement 3.9), `acp.initialize()` rejected (`src/session-mgr.ts:1230`, for example the kiro protocol-version mismatch), `newSessionWithPrompt` rejected (Requirements 2.5, 2.19, 2.20) or the `kiro_session_id` `updateMeta` threw (`src/session-mgr.ts:1244`) — and every one of them takes the failed-start path, so no failure in that region leaves a phantom `active` meta. The `catch` around the spawn-and-setup region first checks the `startingSessions` entry: when it is already marked `aborted` — `abortStartingSessions` marked it before `kill()` and is the only writer for that session — the `catch` skips everything, and otherwise it kills the entry's client with `acp.kill()` (a rejection is logged, never thrown; there is no client to kill when `acpSpawner` itself threw), appends a `session_ended` entry with reason `failed`, writes `sessionFiles.updateMeta(sessionId, { status: 'failed', completed_at, termination_reason: 'failed' })`, the same terminal-meta shape as the subprocess-failure path at `src/session-mgr.ts:1051-1061`, calls `markTerminalAndNotifyReaper(sessionId)` (`:789`) and `removeSessionWorktree(sessionId)` (`:704`) so the session gets a `terminal_at` and its worktree is removed, and rethrows, so no phantom active session remains for `agent-router ls` or `/health`'s `activeSessionCount` (which counts metas with `status` `active`, `src/index.ts:990-991`). `SessionManager.shutdown()` also calls it first (before its early return for an empty registry), so the forced exit on a second signal (`src/index.ts:377`) kills a still-starting client too. In `src/index.ts` the shutdown step at `:463` that reads `await state.continuousRunner.shutdown()` first calls the new synchronous `state.continuousRunner.beginShutdown()`, which sets `shuttingDown = true` (`src/continuous-runner.ts:526`) and clears every `pendingTimers` entry (`:529-532`) without awaiting anything, and then calls `await state.sessionMgr.abortStartingSessions()`, because `ContinuousRunner.shutdown()` awaits the in-flight continuation (`src/continuous-runner.ts:535`), which is the pending `createSession`, and would otherwise wait up to 1800 seconds. Without `beginShutdown()` first, a pending timer (a merge continuation, a retry or a `held_pacing` re-check) or a `_continueRun` in phase `fetching` whose ROADMAP fetch returns can pass the `shuttingDown` checks (`:238`, `:269`) and reach `createSession`; that new starting session is not aborted, and `shutdown()` waits on it in `inFlightContinuations` (`:535`) until a second signal ends it. The aborted spawn makes the runner log `failed to create next session` and stop that run with `item_failed`; runs are in memory, so nothing persists.

| Input | Result |
|---|---|
| `createSession` pending for `acme/api` | `hasActiveSessionForRepo('acme/api')` is `true`. |
| `createSession` rejects | `hasActiveSessionForRepo('acme/api')` is `false` again. |
| `abortStartingSessions()` with one pending opencode start | The client is killed, the process group is gone, `createSession` rejects, a `session_ended` entry with reason `shutdown` is appended, meta is `abandoned` with `shutdown` and `terminal_at`, and the worktree is removed. |
| `abortStartingSessions()` with nothing starting | Resolves at once. |
| `beginShutdown()` with a pending timer | The timer is cleared; no session starts when it would have fired. |
| `beginShutdown()` while a `_continueRun` is in phase `fetching` | The run gets its ROADMAP back, stops at its `shuttingDown` check (`:238`, `:269`) and creates no session. |

Tests: `test/tier1/session-starting.test.ts` [new]: `testHasActiveSessionForRepoCountsStartingSession`, `testStartingSessionClearedWhenCreateSessionFails`, `testAbortStartingSessionsKillsPendingClient`, `testAbortStartingSessionsWritesSessionEndedAndTerminalMeta` (asserts the `session_ended` entry precedes the terminal meta and `terminal_at` is set), `testAbortStartingSessionsEndsOpencodeProcessGroup` (a real `createOpencodeClient` in `delay` mode as the client, with `FAKE_OPENCODE_PIDFILE` set and `FAKE_OPENCODE_DELAY_SECONDS` 5 so the session is still starting, then a check that the process with the pid-file pid is gone and so is its group), `testSessionManagerShutdownAbortsStartingSessions`, `testAbortStartingSessionsWithNothingStarting`, `testBeginShutdownClearsPendingTimers`, `testBeginShutdownStopsFetchPhaseRun`. The `src/index.ts` call order is not unit-tested (shortcut: `src/index.ts` runs `main()` on import).

## Data Models

`RepoAdapterConfig` (opencode), `PacingConfig` and `PacingState` are shown above. Persistent changes:

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `meta.json` field `adapter` | string | optional | absent for sessions created before this wave | Adapter_Name of the adapter that spawned the session (`src/session-files.ts:13`) |
| config `pacing.pacingFilePath` | string | required in a present block | — | path of the Pacing_File |
| config `pacing.pauseAt5h` | number in (0, 1] | optional | `0.9` | block when `pct_5h` is at or above it |
| config `pacing.pauseAt7d` | number in (0, 1] | optional | `0.9` | block when `pct_7d` is at or above it |
| config `repos[].adapter.gateCommand` | array of non-empty strings | required for `opencode` | — | argv prefix placed in front of `opencode` |

Backward compatibility: a session with no `meta.adapter` resumes through the repo lookup as before; a config with no `pacing` and no `opencode` repo takes no new code path (Requirement 7.1).

## Error Handling

| Component | Error condition | Behavior | Criterion |
|---|---|---|---|
| C1 | line is not JSON | throws `SyntaxError('Invalid opencode JSON line')` | 1.4 |
| C1 | line is JSON but not an object | throws `TypeError('opencode event line is not a JSON object')` | 1.5 |
| C2 | prompt process exits non-zero or is ended by a signal | pending prompt rejects `opencode process exited unexpectedly`; an `opencode_exit` notification (`code`, `signal`) and a warning are emitted even with no prompt pending | 2.9, 2.18 |
| C2 | process cannot be started (`error` event) | warning, `opencode_spawn_failed` notification, pending call rejects `opencode process could not be started: <message>`; no group is signalled | 2.19 |
| C2 | no `sessionID` within 1800 s, or `kill()` while `newSessionWithPrompt` is pending | group terminated; rejects `opencode reported no sessionID within 1800 seconds` or `opencode client killed before a sessionID was reported` | 2.20 |
| C2 | `kill()` or `close()` while a `sendPrompt` is waiting or running, or a `sendPrompt` called after the client closed | waiting or later `sendPrompt` rejects `opencode client closed` and spawns nothing; a running `sendPrompt` resolves | 2.24 |
| C2 | a group member survives `SIGKILL` | `log.error`, and `kill()` resolves after a further `KILL_TIMEOUT_SECONDS` | 2.13 |
| C4 | `spawn(opts)` without `WORKDIR` | throws `opencode adapter requires WORKDIR in the spawn environment`; no process starts | 3.9 |
| C2 | first process exits with no `sessionID`, or `cancel()` while `newSessionWithPrompt` waits for one | `newSessionWithPrompt` rejects `opencode process exited before reporting a sessionID` | 2.5, 2.12 |
| C2 | stdout line unparseable | warning logged, `opencode_unparsed` notification, reading continues | 2.11 |
| C3 | `model`, `gateCommand` or `useWorkerUid` problem | `FatalError` with the exact messages; on hot reload the previous config is kept | 3.2-3.4 |
| C4/C5 | adapter name cannot be rebuilt on resume | `Error('adapter "<name>" cannot be rebuilt')`, then `abandonOnRestart`: `abandoned`, `terminated_by_restart`, files kept | 4.7 |
| C6 | pacing file unreadable, not JSON, wrong fields, or stale | warning, `null`, gate releases; never throws | 5.7-5.10 |
| C6 | `pacing` block malformed | `FatalError` with the exact messages | 5.2-5.4 |
| C7 | gate blocks | no session; phase `held_pacing`; re-check every 10 minutes | 6.2 |
| C4 | session spawned with `useWorkerUid` true and an `opencode` adapter | `log.error`, throws `useWorkerUid not supported for opencode adapter`; no process | 3.10 |
| C8 | daemon shuts down while a session is still starting | `beginShutdown()` stops new starts, entry marked `aborted`, client killed, `session_ended` appended, meta `abandoned`/`shutdown` with `terminal_at`, worktree removed, `createSession` rejects; runner stops that run `item_failed` | 8.3, 8.4, 8.6 |
| C8 | a start fails between `acpSpawner` and `registry.add`, including `initialize()` rejecting | client killed, `session_ended` with reason `failed`, meta `failed` with `termination_reason` `failed` and `terminal_at` set, worktree removed, the `catch` skips everything for an entry already marked `aborted`, `createSession` rethrows; no phantom active session in `agent-router ls` or `/health` | 8.5 |

## Testing Strategy

All tests are Tier 1 (`test/tier1/`), run by `npm run test` with no network, no real tokens and no real opencode. The client tests spawn `test/fixtures/fake-opencode.sh` as a real child process, as `test/tier1/mcp-server.test.ts` does for its server; timers are shortened through `heartbeatIntervalMs` and `killTimeoutMs`, and the runner tests use `vi.useFakeTimers()` as `test/tier1/continuous-runner.test.ts` does.

| Category | Component | Strategy | Framework |
|---|---|---|---|
| Event mapping rows, both throw cases, `sessionID` copy | C1 | example-based, `test/tier1/opencode-event-mapper.test.ts` | vitest |
| Fake binary modes | C1 | example-based, spawn the script, map each line, `test/tier1/fake-opencode.test.ts` | vitest |
| Launch argv (including a prompt starting with `-`), `OPENCODE_CONFIG_CONTENT`, MCP translation, no `--auto` | C2 | example-based, `test/tier1/opencode-launch.test.ts` | vitest |
| ACPClient members, `sessionEnded` semantics, failure paths | C2 | example-based against the fake binary, `test/tier1/opencode-client.test.ts` | vitest |
| Heartbeat, `cancel`, `opencode_exit`, spawn failure | C2 | example-based, `test/tier1/opencode-client-lifecycle.test.ts` | vitest |
| Group termination with `hold-group` and `trap-group`, `lastPgid`, start timeout, kill while pending | C2 | example-based, `test/tier1/opencode-client-group.test.ts` | vitest |
| Opencode config validation and `useWorkerUid` refusal | C3 | example-based, `test/tier1/validate-config-opencode.test.ts` | vitest |
| Adapter, adapter map, `resolveAdapterByName` | C4 | example-based, `test/tier1/adapter-map-opencode.test.ts` | vitest |
| `meta.adapter` write and resume argument | C5 | example-based with fake `acpSpawner`, `test/tier1/session-adapter-meta.test.ts` | vitest |
| Pacing helpers and `pacing` config | C6 | example-based, `test/tier1/pacing-gate.test.ts`, `test/tier1/validate-config-pacing.test.ts` | vitest |
| Hold, re-check, stop while held, shutdown, opencode exemption, DTO | C7 | example-based with fake timers, `test/tier1/continuous-runner-pacing.test.ts` | vitest |
| `formatContinuousRunLine` for a held run, and `listRuns` phase | C7 | example-based, `test/tier1/ls-held-pacing.test.ts` | vitest |
| Starting sessions, abort at shutdown | C8 | example-based with a fake `acpSpawner` and a real client in `delay` mode, `test/tier1/session-starting.test.ts` | vitest |
| Regression guards | all | `test/tier1/adapter-map.test.ts`, `test/tier1/continuous-runner.test.ts`, `test/tier1/validate-config.test.ts` re-run with test doubles extended only by the new members | vitest |

Commands: `npm run typecheck`, then `npm run test`; focused run `npx vitest run --project tier1 <file>`.

## Requirements Traceability

| Requirement | Components |
|---|---|
| 1 | C1 |
| 2 | C2 |
| 3 | C3, C4 |
| 4 | C4, C5 |
| 5 | C6 |
| 6 | C7 |
| 7 | C1, C2, C3, C4, C5, C6, C7 |
| 8 | C8 |
