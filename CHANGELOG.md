# Changelog

## [0.2.2]

- Release preparation: version bump to 0.2.2, AGENTS.md and .dev/ workspace in place,
  sandbox (pi-confinement-core/pi-confinement) optional peers confirmed, 54 headless
  scenarios passing, typecheck clean.

## [0.2.1]

- Anti-polling contract for weak models (commit a069271): `bgjob_status` on a still-running job now ends with
  "It is still running. You will be woken automatically … do not call bgjob_status again to wait
  for it.", so the warning is in the place the model actually reads while deciding to check again
  — not only in the `bgjob_run` result it has already scrolled past. A job records
  `lastStatusCheckMs`; a second status check for the same running job within 2 s
  (`STATUS_POLL_COOLDOWN_MS`) is refused with `isError: true` and a "Do not poll" reason, which
  makes a polling loop cost one blocked call instead of a full turn per check. Harness scenario 54
  asserts: three status checks on a running job never wake the agent, the refusal carries the reason,
  a check after the cooldown succeeds, and exactly one wake-up follows the completion.
  Verified end-to-end: `pi --version` shows 0.2.1, all 54 headless scenarios pass (`node tests/harness.mjs`),
  and `tsc --noEmit` is clean.
- Sandbox via `pi-confinement-core` (optional peer dependency, not imported by default).
  New setting `confinementLevel`: `"none"` (default, passthrough, zero runtime dependencies),
  `"policy"` or `"kernel"` — read once at `session_start`. The sandbox policy is loaded from
  `.pi/sandbox.json` and `~/.pi/agent/sandbox.json` via `loadPolicy` (the same files the
  `pi-confinement` extension reads), so both extensions share one configuration. The backend is
  proven with `probePolicy` before any spawn is wrapped (fail-closed: a failed probe degrades to
  `"none"` and records the error; the job is never started unsandboxed). Non-`none` levels wrap the
  single spawn in `startJob` through `wrapSpawn`. The wake message and status line name the level
  (`sandbox: none` / `policy` / `srt (fs+net)`); `session_shutdown` releases sandbox resources
  (`shutdown()`). Windows `killJob` tree-kills the wrapper pid at kernel level. New tool
  `bgjob_confinement_status` reports the active level and policy. No behavior change at the
  default `none` level.
- Integration with the `pi-confinement` extension package (optional peer dependency). When
  installed, `session_start` runs the pi-confinement canary — the same five real attempts
  `/confine test` performs, through the consumer's shell — and `startJob` refuses sandboxed jobs
  when the boundary is not proven (fail-closed, like the probe). Every job's cwd is pre-checked
  with `pathAllowed` (deny-first) before the spawn. Both integrations degrade gracefully: without
  `pi-confinement`, `pi-confinement-core` alone applies. New harness scenarios 51–53.

## [0.1.0]

First release.

- `bgjob_run`, `bgjob_status`, `bgjob_kill`: start a shell command in the background, read its output, stop it.
- One wake-up per job, carrying the exit code and the last 40 lines. Jobs that finish together are reported in one message.
- A command that finishes within 3 seconds returns inline and never wakes the agent.
- Status line above the editor while jobs run, and `/bgjob` to follow or stop a job.
- No timers, watchers or polling loops outside a running job; jobs die with the session.
- Output capped at 2000 lines / 256 KB in memory and 10 MB per log file; ANSI escapes stripped.
- A wake-up waits for an open dialog to close, so no turn starts behind a screen you are reading.
- Never moves a running shell command to the background: a search blocks the turn instead of
  accumulating into a crowd of concurrent processes.

### Compatibility

- Every public name is namespaced: tools `bgjob_run`, `bgjob_status`, `bgjob_kill`, command
  `/bgjob`, widget key and message type `pi-bg-job`, job ids `job1`, `job2`, ... (`bg1` is still
  accepted as an alias). No name is shared with `pi-subagents` (`subagent`, `bg_wait`) or
  `@99percentpeople/pi-background-tasks` (`bg_start`, `bg_wait`, `bg_status`, `bg_logs`, `bg_send`,
  `bg_kill`), so this extension can be installed alongside either of them.
- A job inherits the environment captured at `session_start`, not `process.env` at spawn time. An
  in-process subagent extension may change `process.env` while it starts a child session; a job
  started in the same assistant message must not inherit that temporary environment. The shell and
  the log directory are captured at the same point.
- The tools run with `executionMode: "sequential"`, so a `bgjob_run` in the same assistant message
  as a subagent launch cannot race it.
- `/bgjob` in RPC and JSON mode reports the job list as a notice instead of opening a viewer that
  cannot render there (`custom()` returns `undefined` outside the TUI).
- A dialog opened while the agent is idle keeps blocking wakes across `agent_start`, so a subagent
  fleet view that starts a run is not bypassed. A dialog opened during a run is still cleared by the
  next run start, so a lost `ui_prompt_end` cannot block wakes forever.
- An in-process child session gets its own extension instance, so its `session_shutdown` kills only
  its own jobs, not the parent's.

### Fixed before release

- A killed job was never pruned, so a session that stopped many jobs kept every ring. Killed jobs now
  count toward the finished-jobs cap.
- A multi-byte character split across two writes was decoded as replacement characters. A
  `StringDecoder` now holds the partial bytes.
- A single line longer than the ring, or a line that never ended, could grow without bound. Both keep
  their tail now.
- A job that finished after an Escape started a new turn. The abort is remembered until the next run.
- A result that landed while a dialog was open could be delivered behind it when the run settled.
- A session that started without a shutdown left the previous session's jobs running.
- `bgjob_status` with a non-finite `lines` value returned the whole ring instead of the default tail.
- An escape sequence split across two writes leaked a lone ESC and its literal continuation into the
  tail. The incomplete tail is held for the next chunk, with a 4096-character bound.
- On Windows a Git Bash shell is re-parented to init, so `taskkill /T` on the spawned process killed
  the shell but left the command running: a `find /` job reported "Stopped" and kept scanning for
  hours. The shell now writes its own pid to a sidecar file, and the kill walks that tree with
  `ps -W` and kills each descendant by its Windows pid. The sidecar is removed when the job ends.
