# pi-bg-job

Background jobs for the [Pi](https://pi.dev) coding agent. A long command runs in the background, Pi
carries on or hands back to you, and it is woken once when the job exits — with the exit code and the
last lines of output already in the message.

## Install

```sh
pi install npm:pi-bg-job
```

Then `/reload`, or restart Pi. To try it without installing:

```sh
pi -e ./index.ts
```

## Tools

The model gets four tools:

| Tool | What it does |
| --- | --- |
| `bgjob_run(command, name?)` | Starts a job and returns its id. Waits up to 3 seconds: a command that finishes in that window comes back inline with its output, and never wakes the agent. |
| `bgjob_status(id?, lines?)` | State, elapsed time, exit code and the last lines (default 40, max 200). Without an id, lists every job. On a still-running job the answer ends with "do not call bgjob_status again to wait for it", and a second check within 2 seconds is refused — a weak model that polls costs one blocked call, not a turn per check. |
| `bgjob_kill(id)` | Stops a job and its child processes. On Windows a Git Bash shell is re-parented to init, so the shell writes its own pid first and the kill walks that tree with `ps -W`; `taskkill /T` alone would leave the command running. |
| `bgjob_confinement_status()` | Reports the active sandbox confinement level and policy that background jobs run under. Use it to verify jobs are actually sandboxed before starting sensitive work. |

When a job exits, Pi receives one message:

```
Background job job1 (npm test) finished: exit 0, 1m12s [sandbox: none].
Last 40 lines:
...
log: ~/.pi/agent/tmp/pi-bg-job/12345-a1b2c3-job1.log
```

Jobs that finish close together are reported together. A job you stop yourself is not reported.

## What you see

A status line above the editor while jobs run:

```
▸ job1 npm test · 1m12s
```

and `/bgjob` to look at a job: live output, `↑↓` scroll, `pgup`/`pgdn` page, `end` follow, `x` stop,
`q` close. `/bgjob kill <id>` stops a job without opening it.

The viewer needs a terminal. In RPC and JSON mode, where Pi has no screen to draw on, `/bgjob`
reports the job list as a notice instead of opening a viewer that would never appear.

## Limits

- At most 8 jobs at once; `bgjob_run` refuses the ninth until one is stopped.
- Jobs die with the session: quitting Pi, `/reload`, `/new`, `/resume` and `/fork` all stop them.
- In `pi -p` and `--mode json` Pi does not wait for running jobs before exiting, so their results are
  lost. Use the interactive mode for long jobs.
- Output is capped at 2000 lines or 256 KB per job in memory, and 10 MB per log file. A single
  line longer than the cap keeps its tail, so one huge line cannot exhaust memory.
- After you press Escape, a job that finishes later lands in the context without starting a new turn.
- Logs hold the job's raw output, which may include secrets. They live in
  `~/.pi/agent/tmp/pi-bg-job` and are removed after 7 days.
- Nothing runs when no job runs: no watchers, no scheduler, no polling loop, no timers.

## Settings

| Setting | Values | Default | Meaning |
| --- | --- | --- | --- |
| `confinementLevel` | `"none"` \| `"policy"` \| `"kernel"` | `"none"` | Sandbox level for job commands. `"none"` is a pure passthrough and pulls in no runtime dependency. `"policy"` and `"kernel"` wrap the spawn through `pi-confinement-core` (optional peer dependency); a failed probe throws and the job is never started unsandboxed. Read once at `session_start` alongside `shellPath`. |

With `pi-confinement` installed (also an optional peer), jobs get two more checks: the canary
(`/confine test` logic, five real attempts through the consumer's shell) runs at `session_start`,
and a job is refused if the boundary is not proven; every job's cwd is checked with `pathAllowed`
before the spawn. Without it, `pi-confinement-core` alone applies.

The extension honors Pi's `shellPath` setting, resolved once at `session_start`; change it and reload to pick up a new shell. The sandbox level, when not `"none"`, is applied at the single spawn point (`startJob`) and named in the wake message and status line (`sandbox: none`, `sandbox: policy`, `sandbox: srt (fs+net)`). `session_shutdown` releases any kernel-level sandbox resources (`pi-confinement-core` `shutdown()`).

## Compatibility with subagent and background extensions

Every public name is namespaced, so another extension cannot shadow this one and this one cannot
shadow another:

- Tools: `bgjob_run`, `bgjob_status`, `bgjob_kill`.
- Command: `/bgjob`.
- Widget key and message type: `pi-bg-job`.
- Job ids: `job1`, `job2`, ... (`bg1` is still accepted as an alias).

In particular, `pi-subagents` registers `subagent` and `bg_wait`, and
`@99percentpeople/pi-background-tasks` registers `bg_start`, `bg_wait`, `bg_status`, `bg_logs`,
`bg_send` and `bg_kill`. None of those names is used here, so this extension can be installed
alongside either of them.

A job inherits the environment captured at `session_start`, not `process.env` at spawn time. An
in-process subagent extension may change `process.env` while it starts a child session (pi-subagents
applies its child bindings that way); a job started in the same assistant message must not inherit
that temporary environment. The shell and the log directory are captured at the same point, so a
temporary `PATH` or `PI_CODING_AGENT_DIR` change cannot move them either. The tools also run with
`executionMode: "sequential"`, so a `bgjob_run` in the same assistant message as a subagent launch
cannot race it.

A dialog opened while the agent is idle (for example a subagent fleet view that starts a run) keeps
blocking wakes across `agent_start`. A dialog opened during a run is cleared by the next run start,
so a lost `ui_prompt_end` cannot block wakes forever.

## Development

```sh
node tests/harness.mjs
```

54 headless scenarios, no Pi and no tokens: the fast path, one wake-up per job, exit codes, killing a
process tree, batching, delivery while the agent is busy, delivery after an abort, the memory ring
against the log file, unknown ids, shutdown, the widget ticker, a broken shell path, `/bgjob` with no
jobs, ANSI stripping, the cap on finished jobs, the CPU cost, the viewer, the `/bgjob` list with
several jobs, a wake-up waiting for an open dialog, a result that lands after an abort, a settle
behind an open dialog, the cap on killed jobs, a multi-byte character split across writes, a single
huge line, a non-finite line count, a session that starts while a job runs, an escape sequence split
across writes, the ninth-job refusal, `/bgjob kill`, an empty command, the line-count clamp, the
folded widget, viewer scrolling, the quiet flag reset, namespaced names next to a subagent and
background extension, an in-process child session, the environment snapshot, stale session metadata,
the log directory snapshot, a dialog opened while idle, a lost dialog end, sequential execution, the
old `bg1` alias, a grandchild that outlives the shell on Windows, `/bgjob` without a terminal, a
sandboxed job waking with its level plus `kill` reaching a grandchild through the wrapper, the
confinement status tool reporting the active level and policy, staying at `none` without importing
the sandbox core when no level is requested, the pi-confinement extension being available and the
canary passing, refusal to start a job when the canary fails, and refusal to start a job when the
cwd is outside the policy boundary. Scenario 54 additionally asserts that rapid `bgjob_status`
checks on a running job return `isError: true` with "Do not poll", never wake the agent, and that a
check after the 2 s cooldown succeeds — followed by exactly one wake-up when the job completes.

The harness borrows the real shell resolution and escape stripping from your Pi installation. It finds
it automatically; set `PI_INSTALL` to its `node_modules` directory if it cannot.

`npm run typecheck` needs `npm install` first.

## Last update

2026-12-22 — version 0.2.1 (commit a069271). Anti-polling contract for weak models: `bgjob_status` on a still-running job records `lastStatusCheckMs`, and a second check for the same running job within 2 s (`STATUS_POLL_COOLDOWN_MS`) is refused with `isError: true` and a "Do not poll" reason. A polling loop costs one blocked call instead of a full turn per check. The extension itself never polls — the only timers are the 1 s widget redraw, the 200 ms wake debounce and the 150 ms drain, all `unref`'d. Harness scenario 54 asserts three refused checks, no wake-ups during polling, a successful check after cooldown, and exactly one wake-up on completion. All 54 headless scenarios pass; `tsc --noEmit` is clean.

2026-12-22 — version 0.1.0 (npm). Added optional `confinementLevel` setting (`none`/`policy`/`kernel`)
via optional peer `pi-confinement-core`; wake message and widget name the sandbox level; new
harness scenario 48. The sandbox policy is now loaded from `.pi/sandbox.json` and
`~/.pi/agent/sandbox.json` via `loadPolicy` (same files the `pi-confinement` extension reads), and
the backend is proven with `probePolicy` before any spawn is wrapped. Fail-closed: a failed probe
degrades to `"none"` and records the error. New tool `bgjob_confinement_status` reports the active
level and policy. New harness scenarios 49 and 50. No runtime dependency at the default `none`
level.

2026-12-22 — integration with the `pi-confinement` extension package (optional peer). When
installed, `startJob` additionally (1) runs the pi-confinement canary at `session_start` — the same
five real attempts `/confine test` runs — and refuses to start sandboxed jobs if the boundary is not
proven, and (2) pre-checks the job's cwd with `pathAllowed` (deny-first, advisory). Both
integrations degrade gracefully: without `pi-confinement` installed, only `pi-confinement-core` is
used. New harness scenarios 51–53. No behavior change at the default `none` level.

## License

MIT
