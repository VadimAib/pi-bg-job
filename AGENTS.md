# Agent instructions for pi-bg-job

Read this before changing the extension.

## What this is

A Pi extension that runs shell commands in the background. One file: `index.ts`. No build step, no runtime dependencies.

Four tools: `bgjob_run`, `bgjob_status`, `bgjob_kill`, `bgjob_confinement_status`. One command: `/bgjob`. One widget key and message type: `pi-bg-job`.

A **Job** is a shell command started by `bgjob_run` that outlives the turn that started it. The model is woken once when the job exits, with the exit code and the last lines of output already in the message. The model never polls: `bgjob_status` is for "what is it doing now", never for waiting for a result.

## Rules

- **No resource may run without a job.** No watchers, no schedulers, no polling loops, no always-on timers. Any timer must be created when a job starts and cleared when the last one ends, and must be `unref`'d.
- **The model must never need to poll.** Every wake-up carries the exit code and the output tail. If a change makes `bgjob_status` necessary to learn a result, the change is wrong.
- **Names are namespaced.** Tools are `bgjob_*`, the command is `/bgjob`, and the widget and message type are `pi-bg-job`. Do not add a generic `bg_*` name: `pi-subagents` uses `bg_wait`, and `@99percentpeople/pi-background-tasks` uses `bg_start`, `bg_wait`, `bg_status`, `bg_logs`, `bg_send` and `bg_kill`. pi-agent-brief uses `agent`, `agent-result`, `/agents` and `/agent-cancel` — none of those names overlap.
- **Nothing survives the session.** `session_shutdown` kills every job. Do not add handover, persistence, or state on disk beyond the job logs (`adr/0002`).
- **Every claim about behaviour needs a scenario.** Add it to `tests/harness.mjs` and run `node tests/harness.mjs`. A change without a passing scenario is not done.
- **Check the types.** `npm install` then `npm run typecheck` before calling a change finished.
- Write in English: code, comments, README, commit messages.

## Layer map

```
index.ts          the whole extension: job map, spawn and kill, shell and environment
                  snapshot captured at session_start, bounded ring and log file,
                  fast path, wake-up batching, widget, /bgjob viewer, lifecycle
tests/harness.mjs headless scenarios, run with node
.dev/             local scratch, gitignored: INDEX.md, STATE.md, GLOSSARY.md,
                  adr/, specs/, tmp/, scratch/
```

`index.ts` is the only module — roughly 1290 lines — and it owns everything. There is no second file to touch for a behaviour change. The layers inside it, in call order:

1. `session_start` — captures the environment snapshot, log directory and shell; stops any jobs left by a previous session; prunes logs older than 7 days.
2. `bgjob_run` — spawns the shell (via `startJob`), returns the id, and either returns inline on the 3 s fast path or registers a wake-up.
3. Wake-up delivery — debounced 200 ms, gated on `agent_settled`, no open dialog, and not aborted (`quiet`); jobs finishing close together are reported in one message.
4. `bgjob_status` / `bgjob_kill` / `/bgjob` — read or stop a job; kill also tears down the process tree (Windows Git Bash: `<log>.pid` sidecar + `ps -W` + `taskkill`).
5. `session_shutdown` — kills every job, clears the widget.

## Boundaries

- The extension spawns shell commands only, through the shell resolved once at `session_start`. It does **not** spawn Pi sessions and does not drive `RpcClient`. pi-agent-brief keeps its own entry point and its own `RpcClient` children (`src/runner.ts`): agent runs need permission rules, session files, resume, per-turn usage and budget enforcement, none of which `bgjob_run` provides — it returns an exit code and an output tail. Decision: separate entry points, recorded in `.dev/STATE.md` ("Decided this session").
- **Optional sandbox (opt-in, zero runtime dependencies by default).** A job runs with the same filesystem and network reach as Pi itself unless the user sets `confinementLevel` to `"policy"` or `"kernel"`. The level is read once at `session_start` together with `shellPath`; `"none"` (default) is a pure passthrough and pulls in no runtime dependency. Any other level loads the sandbox policy from `.pi/sandbox.json` and `~/.pi/agent/sandbox.json` via `pi-confinement-core` `loadPolicy` (the same files the `pi-confinement` extension reads), proves the backend with `probePolicy`, and wraps the single spawn in `startJob` through `wrapSpawn`. Fail-closed: a failed probe degrades to `"none"` and records the error; the job is never started unsandboxed. `startJob` remains the only place to change if a full kernel confinement (including the Windows `srt-win` wrapper and `taskkill /T` on the wrapper pid) is later made the default. Confinement, if wanted, belongs on the caller side (`pi-confinement` / `pi-confinement-core`); this extension only hosts the seam.
- **Optional pi-confinement integration (opt-in peer).** When `pi-confinement` is installed, `session_start` additionally runs its canary (`runCanary` with the same five real attempts as `/confine test`, through the consumer's shell) and `startJob` refuses sandboxed jobs when the canary fails — fail-closed, like the probe. Every job's cwd is pre-checked with `pathAllowed` (deny-first, advisory) before the spawn. Without the package, only `pi-confinement-core` applies; both are graceful-degrading imports, never load-time errors.
- The wake message and the status line name the sandbox level: `sandbox: none`, `sandbox: policy` or `sandbox: srt (fs+net)`. `session_shutdown` releases any sandbox resources held outside the process (`pi-confinement-core` `shutdown()`).
- A job inherits the environment captured at `session_start`, not `process.env` at spawn time. Stale `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL` are dropped from the snapshot, mirroring Pi's bash tool.
- The four tools run with `executionMode: "sequential"`, so a `bgjob_run` in the same assistant message as a subagent launch cannot race temporary `process.env` changes.
- No auto-backgrounding of the built-in `bash` tool: a long command blocks the turn instead of being silently moved into a job (`adr/0003`).
- Output is capped at 2000 lines / 256 KB in memory per job and 10 MB per log file; ANSI escapes are stripped. Logs may contain secrets and live in `<agent-dir>/tmp/pi-bg-job`, removed after 7 days.

## Commands and tools

| Tool | Behavior |
| --- | --- |
| `bgjob_run(command, name?)` | Starts a shell command in the background and returns its id. Waits up to 3 s: a command that finishes inside that window comes back inline with its output and never wakes the agent. |
| `bgjob_status(id?, lines?)` | State, elapsed time, exit code and trailing lines (default 40, max 200). Omit the id to list every job. |
| `bgjob_kill(id)` | Stops a job and its child processes. On Windows a Git Bash shell is re-parented to init, so the shell writes its pid to a `<log>.pid` sidecar and the kill walks that tree with `ps -W`. |
| `bgjob_confinement_status()` | Reports the active sandbox confinement level and policy that background jobs run under. |

| Command | Behavior |
| --- | --- |
| `/bgjob` | Lists jobs or opens one job's live viewer (scroll, `x` stop, `q` close). In RPC and JSON mode reports the job list as a notice instead of opening a viewer that cannot render. `/bgjob kill <id>` stops a job without opening the viewer. |

| Surface | Detail |
| --- | --- |
| Widget key / message type | `pi-bg-job`: status line above the editor while jobs run; one message per finished job (jobs finishing close together are batched). |
| Job ids | `job1`, `job2`, … per extension instance; `bg1` is still accepted as an alias. |

## Related repositories (the subagent stack)

- `F:\pi-agent-brief` — subagent delegation with a hard cost ceiling (`agent` tool). Kept as a separate entry point: its children are full Pi sessions driven through `RpcClient` (permission rules, session files, budget enforcement), which `bgjob_run` cannot provide. Both extensions can be installed alongside each other; no public name overlaps.
- `F:\pi-confinement-core` — sandbox seam: `wrapSpawn`, `loadPolicy`, `probePolicy`, `shutdown`. No Pi dependency; optional peer of `pi-bg-job`. Provides the `none` / `policy` / `kernel` levels used by the optional confinement, and process-isolation helpers (`cleanSlate()`, `taskkill /F /IM srt-win.exe`) shared with `pi-agent-brief`.
- `F:\pi-confinement` — the extension half: `/confine`, the `tool_call` guard, and the canary (`runCanary`, `pathAllowed`). Optional peer of `pi-bg-job`: when installed, the canary gates sandboxed jobs at `session_start` and `pathAllowed` pre-checks every job's cwd. Decision pending for pi-agent-brief (F4); not adopted in pi-bg-job (see "Boundaries").

## Checks

- `npm install` then `npm run typecheck` — `tsc --noEmit` against `index.ts`.
- `node tests/harness.mjs` — 54 headless scenarios, no Pi and no tokens (the 48th covers a sandboxed job waking with its level and `kill` reaching a grandchild through the wrapper; 49–50 the confinement status tool and the no-setting default; 51–53 the optional pi-confinement integration: canary pass reported, canary failure refuses the job, and a cwd outside the policy refuses the job; 54 a polling model is told to stop and never wakes the agent).
- Every behavioural change needs a new scenario in `tests/harness.mjs` before it is called finished.

## Layout

```
index.ts          the whole extension
tests/harness.mjs headless scenarios, run with node
.dev/             local scratch, gitignored
```

The `.dev/` workspace never ships; `.gitignore` ignores it.
