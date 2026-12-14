# Agent instructions for pi-bg-job

Read this before changing the extension.

## What this is

A Pi extension that runs shell commands in the background. One file: `index.ts`. No build step, no runtime dependencies.

## Rules

- **No resource may run without a job.** No watchers, no schedulers, no polling loops, no always-on timers. Any timer must be created when a job starts and cleared when the last one ends, and must be `unref`'d.
- **The model must never need to poll.** Every wake-up carries the exit code and the output tail. If a change makes `bgjob_status` necessary to learn a result, the change is wrong.
- **Names are namespaced.** Tools are `bgjob_*`, the command is `/bgjob`, and the widget and message type are `pi-bg-job`. Do not add a generic `bg_*` name: `pi-subagents` uses `bg_wait`, and `@99percentpeople/pi-background-tasks` uses `bg_start`, `bg_wait`, `bg_status`, `bg_logs`, `bg_send` and `bg_kill`.
- **Nothing survives the session.** `session_shutdown` kills every job. Do not add handover, persistence, or state on disk beyond the job logs.
- **Every claim about behaviour needs a scenario.** Add it to `tests/harness.mjs` and run `node tests/harness.mjs`. A change without a passing scenario is not done.
- **Check the types.** `npm install` then `npm run typecheck` before calling a change finished.
- Write in English: code, comments, README, commit messages.

## Layout

```
index.ts          the whole extension
tests/harness.mjs headless scenarios, run with node
.dev/             local scratch, gitignored
```
