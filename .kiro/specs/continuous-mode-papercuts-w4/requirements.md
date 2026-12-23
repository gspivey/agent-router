# Requirements Document: Continuous mode papercuts W4 — opencode adapter and pacing gate

## Introduction

Agent Router runs one agent session per ROADMAP item. This wave adds a local-model agent adapter (`opencode`) and an optional pacing gate that holds continuous-run spawns while the shared Claude usage file shows the 5-hour or 7-day window is nearly used. Waves 1 to 3 land first.

The adapter has four parts: a pure event mapper `parseOpencodeEvent` that turns one JSON line of `opencode run --format json` into an `ACPNotification`; a client (`createOpencodeClient`) that implements every `ACPClient` member (`src/acp.ts:31-42`) over one `opencode run` process per prompt; configuration (`RepoAdapterConfig.type` gains `opencode`, validated in `validateConfig`); and a per-repo adapter (`createOpencodeAdapter`) stored in the adapter map. A fifth part writes `meta.adapter` on every session and passes it back on resume, and a sixth part counts a session that is still starting and ends it at daemon shutdown. The pacing gate is a config block, two pure helpers in `src/pacing-gate.ts`, and a held phase in `src/continuous-runner.ts`.

Gaps in the code today:

1. **No opencode adapter.** `src/adapters/` holds `kiro.ts` and `claude-code.ts` only. `buildAdapterMap` (`src/index.ts:121`, not exported) is `buildAdapterMap(repos: RepoConfig[], defaultAdapter: AgentAdapter, log: Logger): Map<string, AgentAdapter>`; an `if`/`else if` chain on `repo.adapter.type` fills a map keyed by repo slug `owner/name` (`src/index.ts:128`) with `AgentAdapter` values. Because `main()` runs on import of `src/index.ts` (`src/index.ts:1182`), no test can import it, and `test/tier1/adapter-map.test.ts` keeps a pasted copy.
2. **`validateConfig` rejects `opencode`.** `RepoAdapterConfig` has `type` and `model` only (`src/config.ts:130-134`), and `validateConfig` throws unless `adapter.type` is `kiro` or `claude-code` (`src/config.ts:325-328`). Unknown top-level keys are dropped, so a `pacing` block is silently ignored.
3. **No per-session adapter binding.** `SessionMeta` (`src/session-files.ts:13`) has no `adapter` field. On resume, `acpSpawner` (typed at `src/session-mgr.ts:472`, implemented in `src/index.ts:803`) looks the adapter up by repo in the current map, so a config edit can switch a live session from `kiro` to another adapter.
4. **No pacing gate.** There is no `src/pacing-gate.ts`, and `ContinuousRunPhase` (`src/continuous-runner.ts:67`) has no held phase.

Reference scenario (the acceptance case the Tier 1 tests use): a repo config `{ "type": "opencode", "model": "omlx/Qwen3.6-35B-A3B-oQ4", "gateCommand": ["<fake-opencode.sh path>"] }` passes `validateConfig`; `buildAdapterMap` maps the repo slug to the `opencode` adapter; its client runs the fake binary, which prints four JSON lines for `ses_fake1`; `parseOpencodeEvent` maps them; `createSession` writes `meta.adapter: "opencode"`; a continuous run whose usage file shows `pct_5h` of 0.95 and whose repo uses `kiro` enters phase `held_pacing`, and the same run on the `opencode` repo spawns at once.

Verified against `agent-router` at `3ca37db1444c70b44cc8928ac8f4788eefefae60` (branch `development`).

### Product decisions, binding on this spec

1. **One new module owns the adapter map.** `buildAdapterMap` moves to a new exported module `src/adapter-map.ts` with its signature and its slug-keyed `Map<string, AgentAdapter>` unchanged, and gains an `else if` branch for `opencode`. It never throws; config problems are rejected earlier in `validateConfig`, whose reload failure path already logs "retaining previous config" (`src/index.ts:1146`).
2. **The opencode adapter is an `AgentAdapter`.** `createOpencodeAdapter(deps)` returns an `AgentAdapter` with `name: 'opencode'`; its `spawn(SpawnOpts)` returns a new client for every session. The map never holds a client.
3. **One opencode process per prompt, one process group per process.** `sessionEnded` resolves only on `kill()` or `close()`; a per-prompt exit never resolves it, because `monitorSubprocessExit` (`src/session-mgr.ts:1014`) marks the session ended when it resolves.
4. **`meta.adapter` is written for every session** (kiro, claude-code and opencode alike), so no config edit changes a live session's adapter. `kiro` and `claude-code` can be rebuilt on resume; `opencode` can be rebuilt only when the repo's current config still selects it.
5. **The pacing gate reads the owner's usage file.** The file has numeric fields `t` (Unix seconds), `pct_5h` and `pct_7d` (fractions 0 to 1). Block when `pct_5h` is at or above `pauseAt5h` or `pct_7d` is at or above `pauseAt7d`. No `pacing` block means the gate is off.
6. **Only the continuous runner is gated.** Its first spawn in `startRun` and each next spawn in `_continueRun` are gated. One-shot cron fires, CLI `new_session` and webhook-driven sessions are not.
7. **A held run is a run phase, not a session.** `held_pacing` is a `ContinuousRunPhase`; no session exists while a run is held. Every release goes through `_continueRun(repo, { retry: true })`.
8. **`useWorkerUid` plus `opencode` is refused in `validateConfig`.** The gate command cannot run under the `agentworker` uid path.
9. **Every opencode process runs in the session's worktree.** `createSession` passes the daemon's `process.cwd()` as the `cwd` of `newSessionWithPrompt` (`src/session-mgr.ts:1237`), and the worktree reaches the adapter only as `SpawnOpts.env['WORKDIR']` (`src/index.ts:813`). The adapter therefore takes the working directory from `env['WORKDIR']`, ignores the `cwd` argument, and refuses to spawn without it.
10. **A prompt that arrives during a running prompt waits for it.** `injectPrompt` reaches `sendPrompt` through the turn queue, and a webhook prompt that is rejected is dropped (`src/index.ts:195-206`), so `sendPrompt` waits for the running process, including the one `newSessionWithPrompt` started, instead of rejecting.

## Glossary

- **Opencode_Adapter**: NEW the `AgentAdapter` returned by `createOpencodeAdapter`, with `name: 'opencode'`.
- **Opencode_Event_Mapper**: NEW the pure function `parseOpencodeEvent(line)` in `src/adapters/opencode.ts`.
- **Opencode_Client**: NEW the `ACPClient` returned by `createOpencodeClient` in `src/adapters/opencode-client.ts`; one per session.
- **Gate_Command**: NEW the `gateCommand` field of an `opencode` repo adapter config: a non-empty array of strings placed in front of `opencode` on the command line (for example `["flock", "gate.lock"]`).
- **Fake_Opencode**: NEW the shell script `test/fixtures/fake-opencode.sh` that stands in for the gate and `opencode`.
- **Agent_Router**: the single-user TypeScript daemon described in `.kiro/steering/product.md`.
- **Adapter_Map**: the `Map<string, AgentAdapter>` keyed by repo slug `owner/name`, built by `buildAdapterMap`.
- **acpSpawner**: the `createSessionManager` dependency typed at `src/session-mgr.ts:472`; its implementation is the lambda in `src/index.ts:803`.
- **Starting_Session**: NEW a session whose `createSession` call has not yet settled: its ACP client exists but it is not in the registry.
- **Adapter_Name**: the `AgentAdapter.name` of the adapter a session was spawned with: `kiro`, `claude-code` or `opencode`.
- **Pacing_File**: the JSON file at `pacingFilePath` with numeric `t` (Unix seconds), `pct_5h` and `pct_7d`.
- **Pacing_State**: NEW the parsed object `{ t, pct_5h, pct_7d }`.
- **Pacing_Config**: NEW the top-level `pacing` block of `AgentRouterConfig`: `{ pacingFilePath, pauseAt5h, pauseAt7d }`.
- **Held_Pacing_Phase**: NEW the `ContinuousRunPhase` value `held_pacing`: a continuous run waiting for the pacing gate to release.
- **terminated_by_restart**: the existing termination reason `abandonOnRestart` writes for any session that cannot be resumed on startup (`src/session-mgr.ts:724-741`).
- **Tier_1_Tests**: unit tests in `test/tier1/`, run by `npm run test` (`package.json`).

## Constants

| Name | Value | Meaning |
|---|---|---|
| `HEARTBEAT_INTERVAL_SECONDS` | 30 | Silence, in seconds, after which `Opencode_Client` emits a heartbeat while a prompt process runs. |
| `HEARTBEAT_SOURCE` | `router` | `params.source` of the heartbeat notification. |
| `KILL_TIMEOUT_SECONDS` | 5 | Seconds between `SIGTERM` and `SIGKILL` on the process group, and again the longest wait after `SIGKILL`. |
| `KILL_POLL_INTERVAL_MS` | 100 | Milliseconds between checks that the process group is gone. |
| `STDOUT_DRAIN_MS` | 200 | Longest wait, in milliseconds, for a prompt process's stdout to end after its `exit` event. |
| `SESSION_START_TIMEOUT_SECONDS` | 1800 | Longest wait for the first process of `newSessionWithPrompt` to report a `sessionID` (the gate may queue behind another session's lock). |
| `DEFAULT_PACING_THRESHOLD` | 0.90 | Value of `pauseAt5h` and `pauseAt7d` when the field is omitted from a present `pacing` block. |
| `PACING_FILE_MAX_AGE_SECONDS` | 1800 | A `t` more than 1800 seconds before the current time, or more than `PACING_FUTURE_TOLERANCE_SECONDS` after it, makes the file stale. |
| `PACING_FUTURE_TOLERANCE_SECONDS` | 60 | A `t` up to 60 seconds after the current time still counts as fresh, so a watcher writing fractional `time.time()` values or a clock skew within a minute does not release the gate. |
| `PACING_CHECK_INTERVAL_MINUTES` | 10 | Delay between re-checks of a held run. |
| `HELD_PACING_PHASE` | `held_pacing` | The held `ContinuousRunPhase` value. |

### Event mapping (binding)

Every mapped notification has `method: "session/notification"`. `translateNotification` (`src/session-mgr.ts:443`) reads `params.type` as the stream entry type and copies every other `params` key, forcing `source: 'agent'` unless `params.source` is set.

| opencode line | `params` |
|---|---|
| `{"type":"step_start","sessionID":S,...}` | `{ type: "step_start", sessionID: S }` |
| `{"type":"text","sessionID":S,"part":{"text":T}}` | `{ type: "text", sessionID: S, text: T }` (`""` when `part.text` is not a string) |
| `{"type":"tool_use","sessionID":S,"part":{"tool":N,"state":{"status":U,"input":I,"output":O}}}` | `{ type: "tool_use", sessionID: S, tool: N, status: U, input: I, output: O }` (`tool` and `status` are `""` when not strings; `input` and `output` are omitted when absent) |
| `{"type":"step_finish","sessionID":S,"part":{"reason":R}}` | `{ type: "step_finish", sessionID: S, reason: R }` (`""` when `part.reason` is not a string) |
| any other `type` value, or no string `type` | `{ type: "opencode_unknown", sessionID: S, eventType: <the type string, or ""> }` |
| heartbeat (emitted by `Opencode_Client`, not parsed) | `{ type: "heartbeat", source: "router" }` |
| unparseable stdout line (emitted by `Opencode_Client`) | `{ type: "opencode_unparsed", line: <first 200 characters> }` |
| non-zero exit or signal end of a prompt process (emitted by `Opencode_Client`) | `{ type: "opencode_exit", code: <exit code, or null when ended by a signal>, signal: <signal name, or null> }` |
| a prompt process that could not be started (emitted by `Opencode_Client`) | `{ type: "opencode_spawn_failed", error: <the error message> }` |

`sessionID` is omitted from `params` when the line has no string `sessionID`.

### Command line and environment (binding)

For a prompt P, model M, Gate_Command G and optional session id S, `Opencode_Client` runs `G[0]` with arguments `[...G.slice(1), "opencode", "run", "--format", "json", "--model", M, ...(S ? ["--session", S] : []), "--", P]`, detached, with the working directory `workdir` (`SpawnOpts.env['WORKDIR']`, the session's worktree; never the `cwd` argument of `newSessionWithPrompt`), and with the environment `{ ...SpawnOpts.env, OPENCODE_CONFIG_CONTENT: <JSON> }`. The JSON is `{ "permission": { <tool>: "allow" | "deny", ... }, "mcp": { <name>: { "type": "local", "command": [<command>, ...<args>], "environment": { <name>: <value>, ... }, "enabled": true }, ... } }`. The `allow` tools are `read`, `edit`, `glob`, `grep`, `list`, `bash`, `todowrite`, `external_directory`; the `deny` tools are `question`, `task`, `webfetch`, `websearch`, `doom_loop`, `lsp`, `skill`. `mcp` is omitted when no `McpServerEntry` was given. `--auto` is never passed. The `"--"` before `P` keeps a prompt that starts with `-` from being parsed as an option.

## Assumptions and Decisions

Each entry records a question asked while writing this spec, the choice taken and where it
came from. `assumption` means nobody answered: the default was taken and must be confirmed
before implementation.

```text
Q1 [assumption] Where does the opencode branch of the adapter map live? Chosen (A): in a new exported module src/adapter-map.ts, because src/index.ts runs main() on import and cannot be tested.
Q2 [assumption] What does pauseAt5h / pauseAt7d compare against? Chosen (A): the pct_5h and pct_7d fractions in the pacing file, which the owner's usage watcher already writes next to t.
Q3 [assumption] How is the session id for --session obtained? Chosen (A): the first event line's sessionID, read by the client from the mapped notification.
Q4 [assumption] What does meta.adapter store? Chosen (A): the AgentAdapter.name string for every session; resume rebuilds kiro and claude-code, never opencode unless the repo config still selects it.
Q5 [assumption] What is the fake binary? Chosen (A): test/fixtures/fake-opencode.sh, a POSIX shell script (using awk for the loop count of its fractional delays, and a fractional sleep) with nine modes selected by the FAKE_OPENCODE_MODE environment variable.
Q6 [assumption] What does "opencode is exempt" mean? Chosen (A): the runner skips the pacing gate for a repo whose current config has adapter.type opencode.
Q7 [assumption] What is the heartbeat? Chosen (A): method session/notification, params { type: "heartbeat", source: "router" }, sent after each 30 seconds without a stdout event while a prompt process runs.
Q8 [assumption] Where are config problems rejected? Chosen (A): in validateConfig, never in buildAdapterMap, so hot reload keeps the previous config on a bad edit.
Q9 [assumption] What is the shape of gateCommand? Chosen (A): an array of strings (an argv prefix), so no shell splitting is needed.
Q10 [assumption] How do the pacing helper signatures relate to the brief's loadPacingState(filePath) and isPacingBlocked(pacing, thresholds)? Chosen (A): loadPacingState(filePath, nowSec, log) and isPacingBlocked(state, thresholds), because the file read needs a clock and a logger and the comparison needs the parsed state, not the config block.
Q11 [assumption] Which working directory does an opencode process get? Chosen (A): SpawnOpts.env['WORKDIR'], the session worktree; a spawn without it is refused.
Q12 [assumption] What trigger does the spawn log after a pacing release? Chosen (A): retry, because every release calls _continueRun(repo, { retry: true }) and retry already means not a fresh run item; the log line is not changed.
Q13 [assumption] Does a resumed claude-code session keep its configured model? Chosen (A): only while the repo's current config still selects claude-code (resolveAdapterByName returns that adapter); otherwise it is rebuilt with the default model.
Q14 [assumption] How long may the first opencode process wait behind the gate? Chosen (A): SESSION_START_TIMEOUT_SECONDS (1800), a constant; make it a config field when a repo needs another value.
Q15 [assumption] What happens to a session that is still starting when the daemon shuts down? Chosen (A): its client is killed and its meta is marked abandoned with termination_reason shutdown, the values the session manager already writes for a session ended at shutdown.
```

## Requirements

### Requirement 1: Opencode event mapper and fake binary

**User Story:** As a developer of the opencode client, I want a pure function that maps one opencode JSON line to an `ACPNotification`, and a fake opencode binary, so that the client can be tested without opencode installed.

#### Acceptance Criteria

1. WHEN `parseOpencodeEvent(line)` receives a JSON object whose `type` is `step_start`, `text`, `tool_use` or `step_finish`, THE Opencode_Event_Mapper SHALL return an `ACPNotification` whose `method` is `session/notification` and whose `params` follow the event mapping table.
2. WHEN the JSON object has a string `sessionID`, THE Opencode_Event_Mapper SHALL copy it into `params.sessionID`.
3. WHEN the JSON object has any other `type`, or no string `type`, THE Opencode_Event_Mapper SHALL return `params.type` `opencode_unknown` with `params.eventType` set to the `type` string, or to `""` when there is none.
4. IF the line is not valid JSON, THEN THE Opencode_Event_Mapper SHALL throw a `SyntaxError` with the message `Invalid opencode JSON line`.
5. IF the line is valid JSON but not an object (a `null`, array, number, string or boolean), THEN THE Opencode_Event_Mapper SHALL throw a `TypeError` with the message `opencode event line is not a JSON object`.
6. THE Fake_Opencode script SHALL print the JSON lines of the mode named by `FAKE_OPENCODE_MODE` and support nine modes: `normal` (four events for session `ses_fake1`, exit 0), `delay` (sleep `FAKE_OPENCODE_DELAY_SECONDS`, then the `normal` events), `fail` (one `step_start` without `sessionID`, exit 3), `fail-after-session` (one `step_start` with `sessionID` `ses_fake1`, exit 3), `echo-session` (a `text` event whose text is the value after `--session`, and that value as `sessionID`), `hold-group` (start a background `sleep 60` in the same process group, write its pid to `FAKE_OPENCODE_CHILD_PIDFILE`, print one `step_start` with `sessionID` `ses_fake1`, then wait), `trap-group` (as `hold-group`, but the background child ignores `SIGTERM`), `pwd` (one `text` event whose text is the working directory, exit 0) and `garbage` (the non-JSON line `not json`, repeated every 20 milliseconds for `FAKE_OPENCODE_DELAY_SECONDS` seconds and at least once, then the `normal` events).
7. THE Agent_Router's Tier_1_Tests SHALL cover each mapping row, the two throw cases and each Fake_Opencode mode under `npm run test` with no network access, no real API tokens and no real opencode.
8. WHEN `FAKE_OPENCODE_PIDFILE` is set, THE Fake_Opencode script SHALL write its own process id (`$$`) to that file before printing any event line, in every mode, and write the pid of any background child it starts to `FAKE_OPENCODE_CHILD_PIDFILE`.

### Requirement 2: Opencode client

**User Story:** As the daemon, I want an `ACPClient` that runs one `opencode run --format json` process per prompt through a gate command, so that the session manager treats an opencode session like any other.

#### Acceptance Criteria

1. WHEN a prompt is sent, THE Opencode_Client SHALL spawn the process with the command line and environment given in "Command line and environment", detached, in the working directory `workdir`.
2. THE Opencode_Client SHALL set `OPENCODE_CONFIG_CONTENT` with the `permission` map and with one `mcp` entry for each `McpServerEntry` received by `newSessionWithPrompt` or `loadSession`, converting `env` pairs to the `environment` record.
3. THE Opencode_Client SHALL NEVER pass `--auto`.
4. WHEN `newSessionWithPrompt(cwd, prompt, mcpServers)` is called, THE Opencode_Client SHALL spawn the first process in `workdir` (not in `cwd`) without `--session` and resolve with the first `sessionID` seen on its stdout.
5. WHEN the first process exits before any `sessionID` is seen, `newSessionWithPrompt` SHALL reject with the message `opencode process exited before reporting a sessionID`.
6. WHEN `loadSession(id, mcpServers)` is called, THE Opencode_Client SHALL store `id` and the servers, spawn no process, and resolve.
7. WHEN `sendPrompt(prompt)` is called with a stored session id, THE Opencode_Client SHALL spawn a process with `--session <id>` and resolve when that process exits with code 0.
8. IF `sendPrompt` is called with no stored session id, THEN THE Opencode_Client SHALL reject with the message `opencode client has no session`, and with the message `opencode prompt already running` when an earlier `sendPrompt` is still waiting or running.
9. WHEN a prompt process exits with a non-zero code or is ended by a signal, and neither `cancel()` nor `kill()` was called, THE Opencode_Client SHALL reject the pending prompt with the message `opencode process exited unexpectedly`.
10. WHILE a prompt process runs and `HEARTBEAT_INTERVAL_SECONDS` pass with no stdout line that parses as a JSON event, THE Opencode_Client SHALL emit one heartbeat notification, and SHALL restart the interval after each heartbeat and each parsed event (an unparseable line does not restart it).
11. WHEN a stdout line cannot be parsed, THE Opencode_Client SHALL log a warning, emit an `opencode_unparsed` notification and keep reading.
12. WHEN `cancel()` is called, THE Opencode_Client SHALL send `SIGTERM` to the running process group; the pending `sendPrompt` SHALL resolve instead of rejecting, or, when `newSessionWithPrompt` is still waiting for a `sessionID`, SHALL reject it with the message `opencode process exited before reporting a sessionID` (criterion 5); with no process running `cancel()` SHALL do nothing.
13. WHEN `kill()` or `close()` is called, THE Opencode_Client SHALL terminate the process group of the running process, or of the last prompt process while `lastPgid` is still set, with the group-termination helper (`process.kill(-pgid, 'SIGTERM')`, then `SIGKILL` after `KILL_TIMEOUT_SECONDS` while `process.kill(-pgid, 0)` still succeeds, checking every `KILL_POLL_INTERVAL_MS`, finished once `process.kill(-pgid, 0)` throws `ESRCH`, or after a further `KILL_TIMEOUT_SECONDS` following `SIGKILL` with an error logged), so that no member of the group keeps the gate's lock, and then resolve `sessionEnded`; when no group member is alive `kill()` SHALL resolve at once.
14. THE Opencode_Client's `sessionEnded` SHALL resolve only after `kill()` or `close()`, never when a prompt process exits, and `notifications` SHALL end when `sessionEnded` resolves.
15. WHEN `newSession` is called, THE Opencode_Client SHALL reject with the message `opencode adapter does not support newSession; use newSessionWithPrompt`.
16. THE Agent_Router's Tier_1_Tests SHALL cover these criteria against Fake_Opencode only, with `heartbeatIntervalMs` and `killTimeoutMs` injected so no test waits 30 seconds.
17. WHEN `sendPrompt(prompt)` is called while a prompt process is running, including the process started by `newSessionWithPrompt`, THE Opencode_Client SHALL wait for that process to exit, whatever its exit status, and then spawn the `--session` process, so that a prompt injected during the first turn is delivered and the failure of the process the `sendPrompt` did not start never rejects the waiting `sendPrompt`, unless `kill()` or `close()` is called while it waits, in which case criterion 24 applies.
18. WHEN a prompt process exits with a non-zero code or is ended by a signal, THE Opencode_Client SHALL log a warning and emit a notification whose `params` are `{ type: "opencode_exit", code, signal }`, whether or not a `sendPrompt` is pending.
19. IF the operating system cannot start the process (the child emits `error`, for example `ENOENT` or `EACCES` for `gateCommand[0]`), THEN THE Opencode_Client SHALL log a warning, emit a notification whose `params` are `{ type: "opencode_spawn_failed", error }`, and reject the pending `newSessionWithPrompt` or `sendPrompt` with the message `opencode process could not be started: <error message>`, signalling no process group.
20. IF the first process of `newSessionWithPrompt` reports no `sessionID` within `SESSION_START_TIMEOUT_SECONDS`, THEN THE Opencode_Client SHALL terminate its process group with the group-termination helper, without resolving `sessionEnded`, and reject with the message `opencode reported no sessionID within 1800 seconds`; and WHEN `kill()` or `close()` is called while `newSessionWithPrompt` is pending, THE Opencode_Client SHALL reject it with the message `opencode client killed before a sessionID was reported`.
21. WHEN a prompt process is about to be spawned and a member of the previous prompt process's group is still alive, THE Opencode_Client SHALL first terminate that group with the group-termination helper, without resolving `sessionEnded` and without ending `notifications`, so that a leftover member does not keep the gate's lock and the session stays live.
22. WHEN a prompt process exits, THE Opencode_Client SHALL probe its process group once with `process.kill(-pgid, 0)` and clear `lastPgid` when the probe throws `ESRCH`, and SHALL clear `lastPgid` whenever a later probe throws `ESRCH`, so that no signal is sent to a process group id that no longer belongs to the session.
23. WHEN a prompt process emits `exit`, THE Opencode_Client SHALL treat the process as ended after its stdout ends or after `STDOUT_DRAIN_MS`, whichever comes first, so that a backgrounded descendant that keeps stdout open cannot delay the pending or next prompt.
24. WHEN `kill()` or `close()` is called, THE Opencode_Client SHALL resolve a running `sendPrompt` and mark the client closed, so that a `sendPrompt` waiting for a running process or called after the client closed spawns no process and rejects with the message `opencode client closed`.

### Requirement 3: Opencode configuration and adapter map

**User Story:** As a configuration author, I want `adapter.type: "opencode"` with a model and a gate command to be accepted and wired, so that a repo can run on the local model.

#### Acceptance Criteria

1. THE `RepoAdapterConfig.type` SHALL accept `kiro`, `claude-code` and `opencode`, and `RepoAdapterConfig` SHALL gain an optional `gateCommand` array of strings.
2. IF a repo adapter of type `opencode` has no `model` key, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "repos[<i>].adapter.model": required for the opencode adapter`; a `model` that is present but not a non-empty string (including `""`) is rejected first, for every adapter type, by the existing check with the message `Invalid "repos[<i>].adapter.model": must be a non-empty string`.
3. IF a repo adapter of type `opencode` has no `gateCommand` that is a non-empty array of non-empty strings, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "repos[<i>].adapter.gateCommand": must be a non-empty array of non-empty strings`.
4. WHEN the top-level `useWorkerUid` is `true` and any repo adapter has type `opencode`, `validateConfig` SHALL throw a `FatalError` with the message `Invalid "useWorkerUid": the opencode adapter (repos[<i>]) does not support useWorkerUid`.
5. WHEN the adapter `type` is none of the three, `validateConfig` SHALL throw a `FatalError` with the message `Invalid "repos[<i>].adapter.type": must be "kiro", "claude-code" or "opencode", got <value>`.
6. THE `buildAdapterMap` function in `src/adapter-map.ts` SHALL keep the signature `(repos: RepoConfig[], defaultAdapter: AgentAdapter, log: Logger): Map<string, AgentAdapter>`, key the map by repo slug `owner/name`, store `createOpencodeAdapter({ log, model, gateCommand })` for a repo of type `opencode`, and never throw.
7. THE `createOpencodeAdapter` function SHALL return an `AgentAdapter` with `name` `opencode`, whose `spawn(opts)` returns a new Opencode_Client built from `opts.env` and from `opts.env['WORKDIR']` as its `workdir` for each call, whose `installHooks` logs that hooks are not supported, and whose `uninstallHooks` does nothing.
8. WHEN a repo has no adapter, or type `kiro` or `claude-code`, THE `buildAdapterMap` function SHALL return the same entries as `buildAdapterMap` in `src/index.ts` today.
9. IF `opts.env` has no non-empty `WORKDIR`, THEN `spawn(opts)` of the opencode adapter SHALL throw an `Error` with the message `opencode adapter requires WORKDIR in the spawn environment` and start no process.
10. WHEN a session is spawned with `useWorkerUid` true and its adapter is `opencode`, THE `refuseWorkerUid` function in `src/adapter-map.ts` SHALL log an error and throw an `Error` with the message `useWorkerUid not supported for opencode adapter`, whatever the config was when the daemon started, and `acpSpawner` SHALL start no process.

### Requirement 4: Adapter in session metadata and resume

**User Story:** As the session manager, I want each session to remember the adapter that spawned it, so that a config change does not switch a live session's adapter on resume.

#### Acceptance Criteria

1. THE `SessionMeta` SHALL gain an optional `adapter` string.
2. WHEN `createSession` runs and the `adapterNameFor` dependency is wired, THE SessionManager SHALL write `adapter: adapterNameFor(repo)` to `meta.json` through `sessionFiles.updateMeta` before it calls `acpSpawner`, for every session whatever its adapter.
3. WHEN `createSession` calls `acpSpawner` and `adapterNameFor` is wired, THE SessionManager SHALL pass that same name as the fourth argument `adapterName`.
4. WHEN `resumeSessions` resumes a session whose `meta.adapter` is set, THE SessionManager SHALL pass `meta.adapter` as the fourth argument of `acpSpawner`.
5. WHEN a resumed session has no `meta.adapter`, THE SessionManager SHALL pass no `adapterName`, and `acpSpawner` SHALL resolve the adapter by repo in the current Adapter_Map as it does today.
6. WHEN `acpSpawner` receives an `adapterName`, THE `resolveAdapterByName` function SHALL return the repo's current Adapter_Map entry when its `name` equals `adapterName`; otherwise the default adapter for `kiro`, a `createClaudeCodeAdapter({ log })` adapter for `claude-code` (logging the warning `resumed claude-code session rebuilt with the default model` with the session id), and no adapter for any other name.
7. IF `resolveAdapterByName` finds no adapter, THEN it SHALL throw an `Error` with the message `adapter "<adapterName>" cannot be rebuilt`, and the existing catch in `resumeSessions` SHALL call `abandonOnRestart`, leaving the session on disk with status `abandoned` and `termination_reason` `terminated_by_restart`.
8. THE Agent_Router's Tier_1_Tests SHALL cover criteria 4.2 to 4.7 with fake dependencies.

### Requirement 5: Pacing configuration and helpers

**User Story:** As the daemon operator, I want an optional `pacing` block and two pure helpers that read the usage file, so that continuous runs can pause when the Claude windows are nearly used.

#### Acceptance Criteria

1. WHEN the top-level `pacing` block is present, THE `validateConfig` function SHALL require `pacingFilePath` to be a non-empty string and SHALL set `pauseAt5h` and `pauseAt7d` to their value or to `DEFAULT_PACING_THRESHOLD` when omitted, and the result SHALL be `AgentRouterConfig.pacing`.
2. IF `pacing` is not an object, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "pacing": must be an object`.
3. IF `pacingFilePath` is not a non-empty string, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "pacing.pacingFilePath": must be a non-empty string`.
4. IF `pauseAt5h` or `pauseAt7d` is not a number above 0 and not above 1, THEN `validateConfig` SHALL throw a `FatalError` with the message `Invalid "pacing.pauseAt5h": must be a number above 0 and not above 1`, or the same with `pauseAt7d`.
5. WHERE no `pacing` block is configured, THE gate SHALL be off and `AgentRouterConfig.pacing` SHALL be absent.
6. WHEN `loadPacingState(filePath, nowSec, log)` reads a file with numeric `t`, `pct_5h` and `pct_7d` and `t` is not more than `PACING_FUTURE_TOLERANCE_SECONDS` after `nowSec` and `nowSec - t` does not exceed `PACING_FILE_MAX_AGE_SECONDS`, THE function SHALL return `{ t, pct_5h, pct_7d }`.
7. IF the file cannot be read, THEN `loadPacingState` SHALL log the warning `pacing file unreadable` and return `null`.
8. IF the file is not valid JSON, THEN `loadPacingState` SHALL log the warning `pacing file is not valid JSON` and return `null`.
9. IF the file lacks a numeric `t`, `pct_5h` or `pct_7d`, THEN `loadPacingState` SHALL log the warning `pacing file lacks numeric t, pct_5h or pct_7d` and return `null`.
10. IF `t` is more than `PACING_FUTURE_TOLERANCE_SECONDS` after `nowSec` or `nowSec - t` is greater than `PACING_FILE_MAX_AGE_SECONDS`, THEN `loadPacingState` SHALL log the warning `pacing file is stale` and return `null`.
11. WHEN `isPacingBlocked(state, thresholds)` receives a `Pacing_State` whose `pct_5h` is at or above `thresholds.pauseAt5h`, or whose `pct_7d` is at or above `thresholds.pauseAt7d`, THE function SHALL return `blocked`.
12. WHEN `isPacingBlocked` receives `null`, or a state below both thresholds, THE function SHALL return `released`.
13. THE helpers SHALL NOT throw for any file content, and `isPacingBlocked` SHALL read no clock and no file.

### Requirement 6: Pacing hold in the continuous runner

**User Story:** As the operator, I want a continuous run to wait instead of spawning when the usage file says the windows are nearly used, so that agent spend stays within the owner's limits.

#### Acceptance Criteria

1. WHEN `startRun` is about to create its first session, or `_continueRun` is about to create the next one, and `getConfig().pacing` is set and the repo's entry in `getConfig().repos`, read at that moment and not the `repoConfig` argument of `startRun`, has no adapter of type `opencode`, THE ContinuousRunner SHALL load the Pacing_State and evaluate `isPacingBlocked`.
2. WHEN the result is `blocked` THE ContinuousRunner SHALL create no session, set the run's phase to `held_pacing` and schedule a re-check after `PACING_CHECK_INTERVAL_MINUTES`.
3. WHEN a re-check timer fires, THE ContinuousRunner SHALL call `_continueRun(repo, { retry: true })`, so that a held run does not stop with `no_progress`.
4. WHEN the repo's entry in `getConfig().repos`, read at that moment, has an adapter of type `opencode`, THE ContinuousRunner SHALL skip the gate, read no pacing file, log no pacing warning and spawn as if the result were `released`.
5. WHILE a run is in phase `held_pacing`, WHEN `requestStop(repo)` is called, THE ContinuousRunner SHALL clear the re-check timer and stop the run at once with `stop_reason` `operator_request`.
6. WHEN `shutdown()` is called, THE ContinuousRunner SHALL clear the re-check timer of a held run.
7. THE `ContinuousRunDTO` SHALL gain an optional `phase` that is `held_pacing` only while the run has status `running` and phase `held_pacing`, and absent otherwise, including for a run stopped while held.
8. WHEN `agent-router ls` renders a held run, THE `formatContinuousRunLine` function in `src/ls-format.ts` SHALL return the same line as for a running run with the stop-reason column reading `held_pacing`, and `bin/agent-router.ts` prints that line.
9. THE gate SHALL NOT apply to one-shot cron fires, CLI `new_session` or webhook-driven sessions.
10. WHEN the daemon restarts, THE held run SHALL be gone with the other in-memory runs, and the next cron fire or `start-continuous` SHALL evaluate the gate again.

### Requirement 7: Existing behaviour unchanged

**User Story:** As an existing operator, I want my kiro and claude-code repos to behave exactly as before, so that this wave is safe to deploy.

#### Acceptance Criteria

1. WHEN the config has no `pacing` block and no `opencode` repo, THE continuous runner SHALL read no pacing file and log no pacing line, and THE config validation SHALL add no error path, so that apart from Requirements 3.5, 4.2 and 8 the daemon behaves as before this wave.
2. THE existing Tier_1_Tests, including `test/tier1/adapter-map.test.ts`, `test/tier1/continuous-runner.test.ts` and `test/tier1/validate-config.test.ts`, SHALL pass, with test doubles extended only by the new members.

### Requirement 8: Sessions that are still starting

**User Story:** As the daemon operator, I want a session that is still waiting for its first agent response to count as a live session and to be ended at shutdown, so that no second session starts for the same repo and no agent process outlives the daemon.

#### Acceptance Criteria

1. WHILE `createSession` for a repo has not settled, THE SessionManager SHALL count that session in `hasActiveSessionForRepo(repo)`.
2. WHEN `createSession` resolves or rejects, THE SessionManager SHALL stop counting that session as starting.
3. WHEN `abortStartingSessions()` is called, THE SessionManager SHALL mark the `startingSessions` entry of each session that is still starting as `aborted`, kill that session's ACP client, append a `session_ended` entry with reason `shutdown` before the terminal meta, write that session's terminal meta with `status` `abandoned`, `completed_at` and `termination_reason` `shutdown`, and call `markTerminalAndNotifyReaper` and `removeSessionWorktree` for it, so the session gets a `terminal_at` and its worktree is removed.
4. WHEN the daemon shuts down, THE daemon SHALL call the synchronous `beginShutdown()` on the continuous runner and then `abortStartingSessions()` before it waits for the continuous runner to shut down.
5. IF `createSession` rejects at any point after `acpSpawner` returned a client and before it adds the session to the registry, whether `acpSpawner` threw (the opencode adapter's `spawn` without `WORKDIR`, Requirement 3.9), `acp.initialize()` rejected, `newSessionWithPrompt` rejected for any adapter (for opencode the failure modes are the `newSessionWithPrompt` rejections of Requirements 2.5, 2.19 and 2.20) or the `kiro_session_id` `updateMeta` threw, THEN THE SessionManager SHALL kill the client when one exists (a rejection from `kill` is logged, never thrown), append a `session_ended` entry with reason `failed`, write the session's terminal meta with `status` `failed`, `completed_at` and `termination_reason` `failed`, call `markTerminalAndNotifyReaper` and `removeSessionWorktree` for it so the session gets a `terminal_at` and its worktree is removed, and skip all of those writes when `abortStartingSessions` already marked the session's `startingSessions` entry `aborted`, so that `abortStartingSessions` stays the only writer for that session and a failed start leaves no phantom active session in `agent-router ls` or in `/health`'s `activeSessionCount`.
6. WHEN `newSessionWithPrompt` resolves for a session whose `startingSessions` entry `abortStartingSessions()` has already marked `aborted`, THE SessionManager SHALL reject `createSession` before adding the session to the registry, so the aborted session is never registered and `abortStartingSessions` stays the only writer for it.

## Scope

### In scope (this version)

- `parseOpencodeEvent`, the fake opencode script and their Tier 1 tests.
- `createOpencodeClient`, its launch builder and Tier 1 tests against the fake script.
- `opencode` in `RepoAdapterConfig` and `validateConfig`, `createOpencodeAdapter`, and `src/adapter-map.ts`.
- `SessionMeta.adapter`, `adapterNameFor`, the `adapterName` argument of `acpSpawner`, `resolveAdapterByName`, and the spawn-time `useWorkerUid` refusal.
- Starting sessions: counting them in `hasActiveSessionForRepo` and `abortStartingSessions` at shutdown.
- The `pacing` config block, `src/pacing-gate.ts`, the held phase, `requestStop` while held, and the `ls` display in `src/ls-format.ts`.

### Deferred

- Opencode config fields beyond `model` and `gateCommand`.
- Persisting a held run across a daemon restart.

### Out of scope

- Build lanes per code area and the deploy-status merge gate.
- Tier 2 and Tier 3 tests, and any real opencode installation.
- Any change to the `kiro` or `claude-code` adapters.
