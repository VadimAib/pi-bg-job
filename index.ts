/**
 * pi-bg-job — background jobs for the Pi coding agent.
 *
 * Three tools (bgjob_run, bgjob_status, bgjob_kill), one wake-up per job carrying the exit code and
 * the tail of the output, a status line above the editor, and /bgjob to look at or stop a job.
 *
 * Design rules this file follows, in order of importance:
 *
 * 1. No resource runs unless a job runs. The only timers are a 1s redraw ticker that exists while
 *    at least one job is running, a 200ms wake debounce, and a 150ms drain after a job exits.
 *    All of them are unref'd, so they never hold the process open.
 * 2. The model is never asked to poll. Every wake-up carries the result, and the tool descriptions
 *    say so in the place the model reads before calling.
 * 3. Nothing survives the session. session_shutdown kills every job; there is no handover, no
 *    watcher, no scheduler, no state on disk beyond the job logs and the transient `<log>.pid`
 *    sidecar that lets a Windows kill reach a Git Bash tree.
 * 4. Every public name is namespaced. Tools are bgjob_*, the command is /bgjob, and the widget and
 *    message type are pi-bg-job. Another extension that adds background or subagent work can use
 *    bg_*, bg_wait, subagent, or /bg without shadowing this one, and this one never shadows it.
 * 5. A job inherits the environment captured at session_start, not process.env at spawn time. An
 *    in-process subagent extension may change process.env while it starts a child session; a job
 *    started in the same assistant message must not inherit that temporary environment.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, rmSync, statSync, type WriteStream } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  getAgentDir,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { SandboxPolicy } from "pi-confinement-core";

/** Refuse to start more than this many jobs at once. */
const MAX_JOBS = 8;
/** Sandbox level requested by the user setting, default "none" (passthrough, no confinement). */
const DEFAULT_CONFINEMENT_LEVEL: "none" | "policy" | "kernel" = "none";
/** Lines kept in memory per job, for bgjob_status and the viewer. */
const RING_LINES = 2000;
/** Bytes kept in memory per job. */
const RING_BYTES = 256 * 1024;
/** An escape sequence split across writes is held this long before it is given up as text. */
const ESCAPE_CARRY_MAX = 4096;
/** A job's log file stops growing here; the job itself keeps running. */
const LOG_MAX_BYTES = 10 * 1024 * 1024;
/** bgjob_run waits this long for a short command and returns its output inline instead of waking. */
const FAST_PATH_MS = 3000;
/**
 * If bgjob_status is asked about the same running job more often than this, refuse to answer.
 * This stops a model from polling in a loop instead of waiting for the automatic wake-up.
 */
const STATUS_POLL_COOLDOWN_MS = 2000;
/** Jobs that finish close together are reported in one message. */
const WAKE_DEBOUNCE_MS = 200;
/** After a job's shell exits, wait this long for the pipes to drain before reporting. */
const EXIT_DRAIN_MS = 150;
const TAIL_DEFAULT = 40;
const TAIL_MAX = 200;
const VIEWER_LINES = 400;
const WIDGET_KEY = "pi-bg-job";
const MESSAGE_TYPE = "pi-bg-job";
const MAX_WIDGET_ROWS = 3;
/** Finished jobs kept for bgjob_status. Each holds up to RING_BYTES, so the list cannot grow forever. */
const MAX_FINISHED = 20;
/** Logs older than this are removed at session start, so the temp directory cannot grow forever. */
const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

type Status = "running" | "done" | "failed" | "killed";

/** What every tool result carries in `details`, for logs and for programmatic callers. */
interface JobDetails {
  id?: string;
  status?: Status;
  exitCode?: number;
  logPath?: string;
  jobs?: string[];
}

interface Job {
  id: string;
  name: string;
  command: string;
  logPath: string;
  child: ChildProcess;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  status: Status;
  lines: string[];
  bytes: number;
  partial: string;
  logBytes: number;
  logStream?: WriteStream;
  /** Sandbox level this job ran under: "none" | "policy" | "srt (fs+net)". */
  sandboxLevel: string;
  /** Set once the result reached the model, so a job is reported at most once. */
  reported: boolean;
  /** Last time bgjob_status was called for this job, to detect polling loops. */
  lastStatusCheckMs?: number;
  finished: Promise<void>;
}

const duration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
};

/** A short label for a command: its first line, trimmed to something that fits a widget row. */
const shortName = (command: string): string => {
  const first = command.split("\n").find((line) => line.trim()) ?? command;
  const clean = first.trim().replace(/\s+/g, " ");
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
};

/** Accepts "job1", "JOB1", "1", and the old "bg1" spelling. */
const normalizeId = (raw: string): string => {
  const value = raw.trim().toLowerCase();
  if (/^\d+$/.test(value)) return `job${value}`;
  return value.replace(/^bg(?=\d+$)/, "job");
};

/** A POSIX shell on Windows: the only case where the shell re-parents its children away from us. */
const POSIX_SHELL = /(?:^|[\\/])(?:bash|sh|zsh|dash)(?:\.exe)?$/i;

/** The shell writes its own pid here, so a kill can find the tree Windows hides from taskkill. */
const pidFileOf = (logPath: string): string => `${logPath}.pid`;

/** A POSIX single-quoted string: the only quoting that expands nothing inside a path. */
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The Windows pids of a Git Bash shell's descendants.
 *
 * Git Bash re-parents the shell to init, so `taskkill /T` on the spawned process never reaches the
 * command it runs: the shell dies, `find` keeps scanning. `ps -W` is the MSYS view of the same tree,
 * and it carries the Windows pid of every descendant, which is what taskkill needs.
 *
 * The list is collected before the shell is killed: once the shell dies its children are re-parented
 * to init and the tree is gone.
 */
const msysDescendants = (shellPid: number, shellPath: string): number[] => {
  let output = "";
  try {
    output = spawnSync(shellPath, ["-c", "ps -W"], { encoding: "utf8", timeout: 1500, windowsHide: true }).stdout ?? "";
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  const winpid = new Map<number, number>();
  for (const line of output.split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const win = Number(parts[3]);
    if (!Number.isFinite(pid) || !Number.isFinite(win)) continue;
    winpid.set(pid, win);
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  const targets: number[] = [];
  const walk = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      const win = winpid.get(child);
      if (win !== undefined) targets.push(win);
      walk(child);
    }
  };
  walk(shellPid);
  return targets;
};

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, Math.floor(value)));

/** A carriage return rewrites the line in place, as progress bars do; only the last state matters. */
const lastCarriage = (line: string): string => {
  const index = line.lastIndexOf("\r");
  return index === -1 ? line : line.slice(index + 1);
};

/**
 * Where a trailing escape sequence that has not arrived in full starts, or -1 when every sequence in
 * the text is complete. Mirrors the CSI/OSC/APC grammar of Pi's `stripTerminalSequences`, so a
 * sequence split across two writes is held for the next chunk instead of leaking as visible text.
 */
const incompleteEscape = (text: string): number => {
  let i = text.indexOf("\x1b");
  while (i !== -1) {
    const next = text[i + 1];
    if (next === "[") {
      // CSI ends at m, G, K, H or J, the same set Pi strips.
      let end = -1;
      for (let j = i + 2; j < text.length; j++) {
        const c = text.charCodeAt(j);
        if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) {
          end = j + 1;
          break;
        }
      }
      if (end === -1) return i;
      i = text.indexOf("\x1b", end);
      continue;
    }
    if (next === "]" || next === "_") {
      // OSC and APC end at BEL or at ST (ESC \).
      let end = -1;
      for (let j = i + 2; j < text.length; j++) {
        const c = text.charCodeAt(j);
        if (c === 0x07) {
          end = j + 1;
          break;
        }
        if (c === 0x1b && text[j + 1] === "\\") {
          end = j + 2;
          break;
        }
      }
      if (end === -1) return i;
      i = text.indexOf("\x1b", end);
      continue;
    }
    // A lone ESC at the end is the first byte of a sequence that has not arrived yet.
    if (next === undefined) return i;
    // ESC followed by anything else is visible text in Pi's grammar, so it is not held.
    i = text.indexOf("\x1b", i + 1);
  }
  return -1;
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export default function (pi: ExtensionAPI) {
  const jobs = new Map<string, Job>();
  /** Job ids restart at job1 in every extension instance, so the log name needs its own token. */
  const instanceId = Math.random().toString(36).slice(2, 8);
  /** Jobs that finished but whose result has not reached the model yet. */
  let pending: Job[] = [];
  let nextId = 1;
  let busy = false;
  /** The last run ended in an abort: later results land in the context without starting a turn. */
  let quiet = false;
  /** Open extension dialogs. A wake-up waits for them, so no turn starts behind a screen the user is reading. */
  let uiPrompts = 0;
  let sessionActive = false;
  let uiContext: ExtensionContext | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let wakeTimer: NodeJS.Timeout | undefined;
  /** The environment a job inherits, captured at session_start. */
  let jobEnv: NodeJS.ProcessEnv = { ...process.env };
  /** The log directory, captured at session_start so a temporary PI_CODING_AGENT_DIR cannot move it. */
  let logDirectory = "";
  /** The shell resolved at session_start, or the error that resolving it produced. */
  let shellConfig: ReturnType<typeof getShellConfig> | undefined;
  let shellError: string | undefined;
  /** Sandbox level for this session, from the `confinementLevel` setting: "none" | "policy" | "kernel". */
  let confinementLevel: "none" | "policy" | "kernel" = DEFAULT_CONFINEMENT_LEVEL;
  /** Resolved policy for the session; undefined at level "none" (passthrough, no wrap). */
  let confinementPolicy: SandboxPolicy | undefined;
  /** Set when the policy could not be loaded or the backend failed its probe. */
  let confinementProbeError: string | undefined;
  /** Whether pi-confinement-core was successfully imported this session. */
  let confinementCoreAvailable = false;
  /** Whether the pi-confinement extension package is available for utility imports. */
  let confinementExtensionAvailable = false;
  /** Whether the canary verification passed at session start (confinement actually enforced). */
  let confinementCanaryPassed = false;
  /** Canary error message, if any. */
  let confinementCanaryError: string | undefined;
  /** `pathAllowed` imported from pi-confinement, if the package is installed. */
  let confinementPathAllowed: ((path: string, policy: SandboxPolicy, ctx: { cwd: string; sessionAllow?: string[]; sessionDeny?: string[] }) => boolean) | undefined;
  /** `runCanary` imported from pi-confinement, if the package is installed. */
  let confinementRunCanary: ((policy: SandboxPolicy, exec: (spec: { command: string; args: string[]; cwd: string; env: Record<string, string> }) => Promise<{ ok: boolean; output: string; timedOut?: boolean }>, opts: { deniedPath: string; deniedDomain: string; shell?: { shell: string; args: string[]; commandTransport?: "env" | "argv" | "stdin" } }) => Promise<{ pass: boolean; lines: string[] }>) | undefined;
  /** `pickDeniedPath` imported from pi-confinement, if the package is installed. */
  let confinementPickDeniedPath: ((policy: SandboxPolicy, home: string) => string) | undefined;
  /** `pickDeniedDomain` imported from pi-confinement, if the package is installed. */
  let confinementPickDeniedDomain: ((policy: SandboxPolicy) => string) | undefined;
  /** Whether the open dialog was opened while a run was active. */
  let promptOpenedWhileBusy = false;

  const running = (): Job[] => [...jobs.values()].filter((job) => job.status === "running");

  const state = (job: Job): string => {
    if (job.status === "running") return "running";
    if (job.status === "killed") return "killed";
    return `exit ${job.exitCode}`;
  };

  const elapsed = (job: Job): string => duration((job.endedAt ?? Date.now()) - job.startedAt);

  const tail = (job: Job, count: number): string[] => {
    const lines = job.partial ? [...job.lines, lastCarriage(job.partial)] : job.lines;
    return lines.slice(-count);
  };

  const pushLine = (job: Job, line: string): void => {
    // A single line longer than the ring would defeat the byte cap, so keep its tail.
    const text = line.length > RING_BYTES ? line.slice(-RING_BYTES) : line;
    job.lines.push(text);
    job.bytes += Buffer.byteLength(text, "utf8") + 1;
    while (job.lines.length > RING_LINES || (job.bytes > RING_BYTES && job.lines.length > 1)) {
      const dropped = job.lines.shift();
      if (dropped === undefined) break;
      job.bytes -= Buffer.byteLength(dropped, "utf8") + 1;
    }
  };

  const logDir = (): string => join(getAgentDir(), "tmp", "pi-bg-job");

  const startJob = async (
    command: string,
    name: string,
    cwd: string,
  ): Promise<Job> => {
    if (!shellConfig) throw new Error(shellError ?? "The shell is not available.");
    const shell = shellConfig;
    const transport = shell.commandTransport ?? "argv";

    const id = `job${nextId++}`;
    const directory = logDirectory || logDir();
    mkdirSync(directory, { recursive: true });
    const logPath = join(directory, `${process.pid}-${instanceId}-${id}.log`);

    // On Windows a Git Bash shell re-parents its children to init, so `taskkill /T` on this process
    // cannot reach them. The shell writes its own pid first, and killJob walks that tree with
    // `ps -W`. The write is one builtin, so it costs nothing measurable before the command runs.
    const tracked =
      process.platform === "win32" && POSIX_SHELL.test(shell.shell)
        ? `echo $$ > ${shellQuote(pidFileOf(logPath).replace(/\\/g, "/"))}; ${command}`
        : command;
    const args = transport === "argv" ? [...shell.args, tracked] : shell.args;
    const env = transport === "env" ? { ...jobEnv, [SHELL_COMMAND_ENV_VAR]: tracked } : jobEnv;

    // Fail-closed: if the canary proved confinement does not enforce, refuse to start
    // sandboxed jobs rather than running them unsandboxed.
    if (confinementLevel !== "none" && !confinementCanaryPassed) {
      throw new Error(
        `confinement: canary failed, refusing to start unsandboxed: ${confinementCanaryError ?? "unknown reason"}`,
      );
    }
    // Advisory path pre-check: the job's cwd must be inside the policy's allow/deny boundary.
    if (confinementLevel !== "none" && confinementPathAllowed && confinementPolicy) {
      if (!confinementPathAllowed(cwd, confinementPolicy, { cwd, sessionAllow: [], sessionDeny: [] })) {
        throw new Error(`confinement: cwd outside policy: ${cwd}`);
      }
    }

    // Sandbox wrap: only pulled in when the level is not "none" (zero runtime dependencies
    // at the default level). Fail-closed: a failed probe throws, and the job is never started
    // unsandboxed.
    let spawnCommand = shell.shell;
    let spawnArgs = args;
    let spawnCwd = cwd;
    let spawnEnv: Record<string, string> = env as Record<string, string>;
    let sandboxLevel = "none";
    if (confinementLevel !== "none" && confinementPolicy) {
      const { wrapSpawn } = await import("pi-confinement-core");
      const spec = await wrapSpawn(
        { command: shell.shell, args, cwd, env: env as Record<string, string> },
        confinementPolicy,
      );
      spawnCommand = spec.command;
      spawnArgs = spec.args;
      spawnCwd = spec.cwd;
      spawnEnv = spec.env;
      sandboxLevel = spec.describe;
    }

    const child = spawn(spawnCommand, spawnArgs, {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
      // A process group of its own, so a kill reaches the children too. Windows uses taskkill /T.
      detached: process.platform !== "win32",
    });
    if (transport === "stdin") {
      child.stdin?.on("error", () => {});
      child.stdin?.end(tracked);
    }

    let resolveFinished = () => {};
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    const job: Job = {
      id,
      name,
      command,
      logPath,
      child,
      startedAt: Date.now(),
      status: "running",
      lines: [],
      bytes: 0,
      partial: "",
      logBytes: 0,
      sandboxLevel,
      reported: false,
      finished,
    };

    try {
      job.logStream = createWriteStream(logPath, { flags: "a" });
      job.logStream.on("error", () => {
        job.logStream = undefined;
      });
    } catch {
      job.logStream = undefined;
    }

    // A multi-byte character can be split across two chunks; the decoder holds the partial bytes.
    const decoder = new StringDecoder("utf8");
    const consume = (text: string): void => {
      if (!text) return;
      const parts = (job.partial + text).split("\n");
      job.partial = parts.pop() ?? "";
      for (const line of parts) pushLine(job, lastCarriage(line));
      // A line that never ends would otherwise grow without bound; the tail is what matters.
      if (job.partial.length > RING_BYTES) job.partial = job.partial.slice(-RING_BYTES);
    };

    // An escape sequence can be split across two chunks too; hold its tail for the next chunk.
    let carry = "";
    const feed = (raw: string): void => {
      const text = carry + raw;
      carry = "";
      if (!text) return;
      const start = text.includes("\x1b") ? incompleteEscape(text) : -1;
      if (start === -1) {
        consume(stripTerminalSequences(text));
        return;
      }
      consume(stripTerminalSequences(text.slice(0, start)));
      carry = text.slice(start);
      // A sequence that never terminates must not hold the output forever.
      if (carry.length > ESCAPE_CARRY_MAX) {
        consume(stripTerminalSequences(carry));
        carry = "";
      }
    };

    const onData = (chunk: Buffer): void => {
      if (job.endedAt !== undefined) return;
      if (job.logStream && job.logBytes < LOG_MAX_BYTES) {
        job.logBytes += chunk.length;
        if (job.logBytes >= LOG_MAX_BYTES) {
          job.logStream.end();
          job.logStream = undefined;
        } else {
          job.logStream.write(chunk);
        }
      }
      feed(decoder.write(chunk));
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (job.endedAt !== undefined) return;
      job.endedAt = Date.now();
      job.exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
      if (job.status === "running") job.status = job.exitCode === 0 ? "done" : "failed";
      feed(decoder.end());
      if (carry) {
        consume(stripTerminalSequences(carry));
        carry = "";
      }
      if (job.partial) {
        pushLine(job, lastCarriage(job.partial));
        job.partial = "";
      }
      job.logStream?.end();
      job.logStream = undefined;
      try {
        rmSync(pidFileOf(job.logPath), { force: true });
      } catch {
        // A pid file that is already gone is not a problem.
      }
      resolveFinished();
      renderWidget();
      // A job the user stopped needs no wake-up: they know, and the model does not have to react.
      if (job.status !== "killed" && !job.reported) {
        pending.push(job);
        scheduleWake();
      } else {
        pruneFinished();
      }
    };

    child.once("error", (error) => {
      pushLine(job, `pi-bg-job: could not run the command: ${message(error)}`);
      finalize(1, null);
    });

    child.once("exit", (code, signal) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        finalize(code, signal);
      };
      // Not unref'd: this timer is the only thing that guarantees the job is reported when the
      // pipes closed before the exit event, which is the common case for a short command.
      const timer = setTimeout(settle, EXIT_DRAIN_MS);
      let open = 0;
      const drained = (): void => {
        if (--open <= 0) settle();
      };
      const watch = (stream: NodeJS.ReadableStream | null): void => {
        if (!stream) return;
        const readable = stream as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
        // A stream that already ended never emits "end" again, so waiting on it would hang.
        if (readable.readableEnded || readable.destroyed) return;
        open++;
        stream.once("end", drained);
      };
      watch(child.stdout);
      watch(child.stderr);
      if (open === 0) settle();
    });

    jobs.set(id, job);
    renderWidget();
    return job;
  };

  const killJob = (job: Job): void => {
    if (job.status !== "running") return;
    job.status = "killed";
    // The row disappears now, not when the process finally exits.
    renderWidget();
    // A killed job is never reported, so it needs its own path into the finished-jobs cap.
    pruneFinished();
    const pid = job.child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
      const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      // At the kernel level the spawned pid is the wrapper (srt-win.exe -> cmd.exe -> shell),
      // so a tree-kill on it reaches the shell and every grandchild. At other levels the spawned
      // pid is the shell itself, and the pid-file / ps -W path below handles the Git Bash case.
      if (job.sandboxLevel === "srt (fs+net)") {
        try {
          spawnSync(taskkill, ["/F", "/T", "/PID", String(pid)], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 1500,
          });
        } catch {
          // Nothing else to try on Windows.
        }
        return;
      }
      const pidFile = pidFileOf(job.logPath);
      // Collect the tree first: once the shell dies its children are re-parented to init and the
      // tree `taskkill /T` cannot see is gone for good.
      let descendants: number[] = [];
      if (POSIX_SHELL.test(shellConfig?.shell ?? "")) {
        try {
          const shellPid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isFinite(shellPid) && shellPid > 0) descendants = msysDescendants(shellPid, shellConfig!.shell);
        } catch {
          // No pid file: the shell had not run its first command yet, so the fallback is all there is.
        }
      }
      try {
        rmSync(pidFile, { force: true });
      } catch {
        // A pid file that is already gone is not a problem.
      }
      // The shell goes first, and synchronously: an async kill races the descendant kill, and a
      // shell whose `sleep` dies first runs its next command before its own kill lands.
      try {
        spawnSync(taskkill, ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 1500,
        });
      } catch {
        // Nothing else to try on Windows.
      }
      for (const win of descendants) {
        try {
          const killer = spawn(taskkill, ["/F", "/PID", String(win)], {
            stdio: "ignore",
            windowsHide: true,
            detached: true,
          });
          killer.once("error", () => {});
          killer.unref();
        } catch {
          // Nothing else to try on Windows.
        }
      }
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The job is already gone.
      }
    }
  };

  const describe = (job: Job): string => {
    const lines = tail(job, TAIL_DEFAULT);
    const body = lines.length ? lines.join("\n") : "(no output)";
    return `Background job ${job.id} (${job.name}) finished: ${state(job)}, ${elapsed(job)} [sandbox: ${job.sandboxLevel}].\nLast ${lines.length} lines:\n${body}\nlog: ${job.logPath}`;
  };

  const flush = (): void => {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    const ready = pending.filter((job) => !job.reported);
    pending = [];
    if (!ready.length) {
      pruneFinished();
      return;
    }
    for (const job of ready) job.reported = true;
    try {
      pi.sendMessage(
        {
          customType: MESSAGE_TYPE,
          content: ready.map(describe).join("\n\n"),
          display: true,
          details: { jobs: ready.map((job) => job.id) },
        },
        { triggerTurn: !quiet },
      );
    } catch {
      // This runs from a timer callback, where a throw would take the whole process down.
      // The jobs are already marked reported, so they are not retried.
    }
    pruneFinished();
  };

  const scheduleWake = (): void => {
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      // While the agent works, the result waits for agent_settled instead of interrupting it.
      if (!busy && uiPrompts === 0) flush();
    }, WAKE_DEBOUNCE_MS);
    wakeTimer.unref?.();
  };

  const renderWidget = (): void => {
    const context = uiContext;
    if (!context || !sessionActive || !context.hasUI) return;
    const live = running();
    if (!live.length) {
      stopTicker();
      setWidget(context, undefined);
      return;
    }
    const rows =
      live.length <= MAX_WIDGET_ROWS
        ? live.map(
            (job) => `▸ ${job.id} ${job.name} · ${elapsed(job)} · sandbox: ${job.sandboxLevel}`,
          )
        : [
            `▸ ${live.length} jobs · ${elapsed(live[0])} · sandbox: ${live[0].sandboxLevel}`,
          ];
    setWidget(context, rows);
    startTicker();
  };

  /** The context can go stale with the session, and a redraw must never throw into a tool call. */
  const setWidget = (context: ExtensionContext, rows: string[] | undefined): void => {
    try {
      context.ui.setWidget(WIDGET_KEY, rows);
    } catch {
      // The session is gone; the next session_start installs a fresh context.
    }
  };

  /** Drops the oldest finished jobs, so a long session cannot accumulate their buffers. */
  const pruneFinished = (): void => {
    // A killed job is never reported, but it still holds a ring, so it counts as finished here.
    const finished = [...jobs.values()].filter(
      (job) => job.status !== "running" && (job.reported || job.status === "killed"),
    );
    if (finished.length <= MAX_FINISHED) return;
    for (const job of finished.slice(0, finished.length - MAX_FINISHED)) jobs.delete(job.id);
  };

  const startTicker = (): void => {
    if (ticker) return;
    ticker = setInterval(renderWidget, 1000);
    ticker.unref?.();
  };

  const stopTicker = (): void => {
    if (!ticker) return;
    clearInterval(ticker);
    ticker = undefined;
  };

  const stopAll = (): void => {
    for (const job of jobs.values()) {
      if (job.status === "running") killJob(job);
      job.logStream?.end();
      job.logStream = undefined;
    }
    jobs.clear();
    pending = [];
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    stopTicker();
  };

  /** Removes logs left behind by earlier sessions. Best effort: a failure here must not stop startup. */
  const pruneLogs = (): void => {
    try {
      const directory = logDirectory || logDir();
      const cutoff = Date.now() - LOG_KEEP_MS;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        // A sidecar left by a Pi that was force-killed would otherwise stay forever.
        if (!entry.isFile() || !(entry.name.endsWith(".log") || entry.name.endsWith(".pid"))) continue;
        const path = join(directory, entry.name);
        try {
          if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
        } catch {
          // A log that vanished or cannot be read is not a problem.
        }
      }
    } catch {
      // No log directory yet.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    sessionActive = true;
    busy = false;
    quiet = false;
    uiPrompts = 0;
    promptOpenedWhileBusy = false;
    uiContext = ctx;
    // A session that starts without a shutdown must not leave the previous session's jobs running.
    stopAll();
    // Capture the session's environment, log directory and shell once. An in-process subagent
    // extension may change process.env while it starts a child session; a job must not inherit that.
    jobEnv = { ...process.env };
    delete jobEnv.PI_SESSION_ID;
    delete jobEnv.PI_SESSION_FILE;
    delete jobEnv.PI_PROVIDER;
    delete jobEnv.PI_MODEL;
    delete jobEnv.PI_REASONING_LEVEL;
    logDirectory = logDir();
    try {
      const settings = pi.getSettings() as {
        shellPath?: string;
        confinementLevel?: string;
      };
      shellConfig = getShellConfig(settings.shellPath);
      shellError = undefined;
      const rawLevel = settings.confinementLevel;
      if (rawLevel === undefined || rawLevel === "none") {
        confinementLevel = "none";
        confinementPolicy = undefined;
        confinementProbeError = undefined;
      } else if (rawLevel === "policy" || rawLevel === "kernel") {
        // Load the sandbox policy from the same files pi-confinement reads
        // (.pi/sandbox.json, then ~/.pi/agent/sandbox.json) and probe the backend.
        // Fail-closed: on failure, degrade to passthrough and record the error.
        try {
          const { loadPolicy, probePolicy } = await import("pi-confinement-core");
          confinementCoreAvailable = true;
          confinementPolicy = await loadPolicy(ctx.cwd);
          // The setting is the user's explicit request: it overrides the level stored
          // in the policy file. The policy file still supplies all rules (allow/deny
          // lists, denyEnv, cwd). The probe then proves the backend for that level.
          confinementPolicy.level = rawLevel;
          const probe = await probePolicy(confinementPolicy);
          if (probe.ok) {
            confinementLevel = probe.level;
            confinementProbeError = undefined;
            // Try to import utility functions from pi-confinement (the extension package).
            // Optional: if not installed, degrade to pi-confinement-core directly.
            try {
              const mod = await import("pi-confinement");
              confinementExtensionAvailable = true;
              confinementPathAllowed = mod.pathAllowed;
              confinementRunCanary = mod.runCanary;
              confinementPickDeniedPath = mod.pickDeniedPath;
              confinementPickDeniedDomain = mod.pickDeniedDomain;
              // Run the canary to prove confinement actually works before allowing sandboxed jobs.
              // Fail-closed: if the canary fails, jobs are not started unsandboxed.
              if (confinementLevel !== "none" && confinementPolicy) {
                const shellLike: { shell: string; args: string[]; commandTransport?: "env" | "argv" | "stdin" } = {
                  shell: shellConfig!.shell,
                  args: shellConfig!.args,
                  commandTransport: shellConfig!.commandTransport as "env" | "argv" | "stdin" | undefined,
                };
                const canaryExec = async (spec: { command: string; args: string[]; cwd: string; env: Record<string, string> }): Promise<{ ok: boolean; output: string; timedOut?: boolean }> => {
                  const { wrapSpawn } = await import("pi-confinement-core");
                  const wrapped = await wrapSpawn(spec, confinementPolicy!);
                  const child = spawn(wrapped.command, wrapped.args, { cwd: wrapped.cwd, env: wrapped.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
                  let output = "";
                  const onData = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
                  child.stdout?.on("data", onData);
                  child.stderr?.on("data", onData);
                  const result = await new Promise<{ ok: boolean; output: string; timedOut?: boolean }>((resolve) => {
                    const timer = setTimeout(() => { try { child.kill(); } catch {}; resolve({ ok: false, output, timedOut: true }); }, 10000);
                    child.once("exit", (code) => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
                  });
                  return result;
                };
                const canary = await confinementRunCanary!(confinementPolicy, canaryExec, {
                  deniedPath: confinementPickDeniedPath!(confinementPolicy, homedir()),
                  deniedDomain: confinementPickDeniedDomain!(confinementPolicy),
                  shell: shellLike,
                });
                confinementCanaryPassed = canary.pass;
                if (!canary.pass) {
                  confinementCanaryError = canary.lines.join("; ");
                }
              }
            } catch {
              // pi-confinement is not installed: no extension-level utilities.
            }
          } else {
            confinementLevel = "none";
            confinementPolicy = undefined;
            confinementProbeError = probe.reason ?? "probe failed";
          }
        } catch (error) {
          // pi-confinement-core is not installed or failed to load: degrade to passthrough.
          // The core was not imported, so shutdown() must not try to import it again.
          confinementCoreAvailable = false;
          confinementLevel = "none";
          confinementPolicy = undefined;
          confinementProbeError = message(error);
        }
      } else {
        // Unknown value: degrade to passthrough rather than run under a level we don't understand.
        confinementLevel = "none";
        confinementPolicy = undefined;
        confinementProbeError = undefined;
      }
    } catch (error) {
      shellConfig = undefined;
      shellError = message(error);
    }
    pruneLogs();
  });

  pi.on("session_shutdown", async () => {
    sessionActive = false;
    promptOpenedWhileBusy = false;
    stopAll();
    if (uiContext) setWidget(uiContext, undefined);
    uiContext = undefined;
    // Release any sandbox resources held outside this process (srt-win.exe helpers,
    // the session lock). Best-effort: a failure here must not stop shutdown.
    if (confinementCoreAvailable) {
      try {
        const { shutdown } = await import("pi-confinement-core");
        await shutdown();
      } catch {
        // Best-effort teardown.
      }
    }
  });

  pi.on("agent_start", async () => {
    busy = true;
    // A new run is the user asking for activity again, so an earlier abort no longer silences wakes.
    quiet = false;
    // A dialog opened during the previous run cannot outlive it, so a lost ui_prompt_end cannot
    // block wakes forever. A dialog opened while idle can outlive a run (a subagent extension's
    // fleet view that starts a run, for example), so it keeps blocking wakes across agent_start.
    if (uiPrompts > 0 && promptOpenedWhileBusy) {
      uiPrompts = 0;
      promptOpenedWhileBusy = false;
    }
  });

  pi.on("ui_prompt_start", async () => {
    if (uiPrompts === 0) promptOpenedWhileBusy = busy;
    uiPrompts++;
  });

  pi.on("ui_prompt_end", async () => {
    uiPrompts = Math.max(0, uiPrompts - 1);
    if (uiPrompts === 0) promptOpenedWhileBusy = false;
    // The result waited for the screen to close; deliver it now rather than at the next settle.
    if (uiPrompts === 0 && !busy) flush();
  });

  pi.on("agent_settled", async (event) => {
    busy = false;
    // After an abort the user asked for quiet: later results land in the context without a new turn.
    quiet = event.aborted;
    // A dialog that is still open owns the screen; its ui_prompt_end delivers the result.
    if (uiPrompts === 0) flush();
  });

  pi.registerTool({
    name: "bgjob_run",
    label: "Background job",
    description:
      "Start a shell command in the background and return immediately. Use it for anything that may take more than about 30 seconds: builds, test suites, installs, downloads, training runs, dev servers. Do not use it for commands whose output you need right now — run those with bash. Returns a job id. You are woken once, with the exit code and the last 40 lines, when the job finishes. Do not poll bgjob_status in a loop.",
    promptSnippet:
      "bgjob_run - run a long command in the background; you are woken once with its exit code and output when it finishes",
    promptGuidelines: [
      "Long commands (builds, test suites, installs, downloads) belong in bgjob_run, not bash: bash blocks the turn.",
    ],
    // The tools share the job map and the session's environment snapshot, so they must not run in
    // parallel with another tool call. This also keeps a bgjob_run in the same assistant message as
    // a subagent launch from racing the subagent extension's temporary process.env changes.
    executionMode: "sequential",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      name: Type.Optional(Type.String({ description: "Short label for the job list, for example 'npm test'" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<JobDetails>> {
      const command = params.command?.trim() ?? "";
      if (!command) {
        return { content: [{ type: "text", text: "bgjob_run needs a non-empty command." }], details: {}, isError: true };
      }
      const live = running();
      if (live.length >= MAX_JOBS) {
        return {
          content: [
            {
              type: "text",
              text: `${MAX_JOBS} jobs are already running (${live.map((job) => job.id).join(", ")}). Stop one with bgjob_kill before starting another.`,
            },
          ],
          details: {},
          isError: true,
        };
      }

      let job: Job;
      try {
        job = await startJob(command, params.name?.trim() || shortName(command), ctx.cwd);
      } catch (error) {
        return {
          content: [{ type: "text", text: `Could not start the job: ${message(error)}` }],
          details: {},
          isError: true,
        };
      }

      // A command that finishes right away costs a whole turn if it wakes the agent, so wait a
      // little and hand the output back inline instead.
      const quick = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), FAST_PATH_MS);
        timer.unref?.();
        void job.finished.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

      if (quick) {
        job.reported = true;
        pending = pending.filter((entry) => entry !== job);
        pruneFinished();
        const lines = tail(job, TAIL_DEFAULT);
        return {
          content: [
            {
              type: "text",
              text: `${job.id} (${job.name}) finished in ${elapsed(job)}: ${state(job)}.\nOutput:\n${lines.length ? lines.join("\n") : "(no output)"}\nlog: ${job.logPath}`,
            },
          ],
          details: { id: job.id, status: job.status, exitCode: job.exitCode, logPath: job.logPath },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Started ${job.id} (${job.name}). Log: ${job.logPath}\nDo not poll: you will be woken with the exit code and the last ${TAIL_DEFAULT} lines when it finishes.`,
          },
        ],
        details: { id: job.id, status: job.status, logPath: job.logPath },
      };
    },
  });

  pi.registerTool({
    name: "bgjob_status",
    label: "Background job status",
    description:
      "Show a background job's state and its latest output. Call it once when you need to know what a job is doing now. Do not call it repeatedly to wait for a job to finish — you are woken automatically when it exits.",
    promptSnippet: "bgjob_status - show a background job's state and latest output",
    executionMode: "sequential",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "Job id, for example job1. Omit to list every job." })),
      lines: Type.Optional(
        Type.Number({ description: `How many trailing lines to show (default ${TAIL_DEFAULT}, max ${TAIL_MAX})` }),
      ),
    }),
    async execute(_toolCallId, params): Promise<AgentToolResult<JobDetails>> {
      const raw = params.id?.trim();
      if (!raw) {
        if (!jobs.size) {
          return { content: [{ type: "text", text: "No background jobs in this session." }], details: {} };
        }
        const rows = [...jobs.values()].map(
          (job) => `${job.id} ${job.name} · ${state(job)} · ${elapsed(job)}`,
        );
        return { content: [{ type: "text", text: rows.join("\n") }], details: { jobs: [...jobs.keys()] } };
      }
      const job = jobs.get(normalizeId(raw));
      if (!job) {
        return {
          content: [
            {
              type: "text",
              text: `No background job ${raw}. Known jobs: ${[...jobs.keys()].join(", ") || "none"}.`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      // Discourage polling loops: if the job is still running and we were just asked about it,
      // refuse to answer again so the model learns to wait for the automatic wake-up instead.
      if (job.status === "running" && job.lastStatusCheckMs !== undefined) {
        const since = Date.now() - job.lastStatusCheckMs;
        if (since < STATUS_POLL_COOLDOWN_MS) {
          return {
            content: [
              {
                type: "text",
                text: `${job.id} (${job.name}) · running · ${elapsed(job)}\nYou already checked this job ${Math.round(since / 1000)}s ago. Do not poll: you will be woken automatically with the exit code and the last ${TAIL_DEFAULT} lines when it finishes.`,
              },
            ],
            details: { id: job.id, status: job.status, logPath: job.logPath },
            isError: true,
          };
        }
      }
      job.lastStatusCheckMs = Date.now();

      const requested = params.lines;
      const count = clamp(
        typeof requested === "number" && Number.isFinite(requested) ? requested : TAIL_DEFAULT,
        1,
        TAIL_MAX,
      );
      const lines = tail(job, count);
      const head = `${job.id} (${job.name}) · ${state(job)} · ${elapsed(job)}\nlog: ${job.logPath}`;
      const body = `${head}\n${lines.length ? lines.join("\n") : "(no output yet)"}`;
      const hint =
        job.status === "running"
          ? "\nIt is still running. You will be woken automatically with the exit code and the tail when it finishes — do not call bgjob_status again to wait for it."
          : "";
      return {
        content: [{ type: "text", text: `${body}${hint}` }],
        details: { id: job.id, status: job.status, exitCode: job.exitCode, logPath: job.logPath },
      };
    },
  });

  pi.registerTool({
    name: "bgjob_kill",
    label: "Stop background job",
    description: "Stop a running background job and its child processes.",
    promptSnippet: "bgjob_kill - stop a running background job and its child processes",
    executionMode: "sequential",
    parameters: Type.Object({
      id: Type.String({ description: "Job id, for example job1" }),
    }),
    async execute(_toolCallId, params): Promise<AgentToolResult<JobDetails>> {
      const job = jobs.get(normalizeId(params.id));
      if (!job) {
        return {
          content: [{ type: "text", text: `No background job ${params.id}.` }],
          details: {},
          isError: true,
        };
      }
      if (job.status !== "running") {
        return {
          content: [{ type: "text", text: `${job.id} already finished (${state(job)}).` }],
          details: { id: job.id, status: job.status, exitCode: job.exitCode },
        };
      }
      killJob(job);
      return {
        content: [{ type: "text", text: `Stopped ${job.id} (${job.name}).` }],
        details: { id: job.id, status: job.status },
      };
    },
  });

  pi.registerTool({
    name: "bgjob_confinement_status",
    label: "Background job confinement status",
    description:
      "Report the active sandbox confinement level and policy that background jobs run under. " +
      "Use this to verify jobs are actually sandboxed before starting sensitive work.",
    promptSnippet: "bgjob_confinement_status - report the sandbox level and policy for background jobs",
    executionMode: "sequential",
    parameters: Type.Object({}),
    async execute(): Promise<AgentToolResult<JobDetails>> {
      const lines = [
        `level: ${confinementLevel}`,
        `core: ${confinementCoreAvailable ? "available" : "not imported"}`,
        `extension: ${confinementExtensionAvailable ? "available" : "not imported"}`,
      ];
      if (confinementProbeError !== undefined) {
        lines.push(`probe error: ${confinementProbeError}`);
      }
      if (confinementLevel !== "none") {
        lines.push(`canary: ${confinementCanaryPassed ? "pass" : "fail"}`);
        if (confinementCanaryError !== undefined) {
          lines.push(`canary error: ${confinementCanaryError}`);
        }
      }
      if (confinementPolicy) {
        const p = confinementPolicy;
        lines.push(`policy cwd: ${p.cwd}`);
        lines.push(`allowRead: ${p.allowRead.join(", ") || "(none)"}`);
        lines.push(`allowWrite: ${p.allowWrite.join(", ") || "(none)"}`);
        lines.push(`denyRead: ${p.denyRead.join(", ") || "(none)"}`);
        lines.push(`denyWrite: ${p.denyWrite.join(", ") || "(none)"}`);
        lines.push(`allowedDomains: ${p.allowedDomains.join(", ") || "(none)"}`);
        lines.push(`deniedDomains: ${p.deniedDomains.join(", ") || "(none)"}`);
        lines.push(`allowedCommands: ${p.allowedCommands.join(", ") || "(none)"}`);
        lines.push(`denyEnv: ${p.denyEnv.join(", ") || "(none)"}`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {},
      };
    },
  });

  const view = async (job: Job, ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      // null follows the tail as output arrives; a number pins the top visible line.
      let scrollTop: number | null = null;
      let confirmKill = false;
      const pageHeight = (): number => Math.max(3, Math.min(20, Math.floor(tui.terminal.rows / 2)));
      const scroll = (delta: number): void => {
        const total = tail(job, VIEWER_LINES).length;
        const maxTop = Math.max(0, total - pageHeight());
        const current = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);
        const target = Math.max(0, Math.min(maxTop, current + delta));
        scrollTop = target >= maxTop ? null : target;
        tui.requestRender();
      };
      const upKey = keybindings.getKeys("tui.select.up")[0] ?? "up";
      const downKey = keybindings.getKeys("tui.select.down")[0] ?? "down";
      const pageUpKey = keybindings.getKeys("tui.select.pageUp")[0] ?? "pageUp";
      const pageDownKey = keybindings.getKeys("tui.select.pageDown")[0] ?? "pageDown";
      const footLine = `${upKey}/${downKey} scroll · ${pageUpKey}/${pageDownKey} page · end follow · x stop · q close`;
      // Only while this screen is open, and disposed with it.
      const timer = setInterval(() => tui.requestRender(), 1000);
      timer.unref?.();
      return {
        dispose: () => clearInterval(timer),
        invalidate() {},
        capturesViewportInput: true,
        handleInput(data: string) {
          if (confirmKill) {
            confirmKill = false;
            if (data === "x" && job.status === "running") killJob(job);
            return tui.requestRender();
          }
          if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || data === "q") return done();
          if (data === "x" && job.status === "running") {
            confirmKill = true;
            return tui.requestRender();
          }
          if (keybindings.matches(data, "tui.select.up")) return scroll(-1);
          if (keybindings.matches(data, "tui.select.down")) return scroll(1);
          if (keybindings.matches(data, "tui.select.pageUp")) return scroll(-pageHeight());
          if (keybindings.matches(data, "tui.select.pageDown")) return scroll(pageHeight());
          if (matchesKey(data, Key.end)) {
            scrollTop = null;
            return tui.requestRender();
          }
        },
        render(width: number) {
          const lines = tail(job, VIEWER_LINES);
          const height = pageHeight();
          const maxTop = Math.max(0, lines.length - height);
          const top = scrollTop === null ? maxTop : Math.min(scrollTop, maxTop);
          const head = `${job.id} (${job.name}) · ${state(job)} · ${elapsed(job)}`;
          const foot = confirmKill
            ? "press x again to stop this job, any other key cancels"
            : footLine;
          return [
            truncateToWidth(theme.fg("accent", head), width),
            ...lines.slice(top, top + height).map((line) => truncateToWidth(line, width)),
            truncateToWidth(theme.fg("dim", foot), width),
          ];
        },
      };
    });
  };

  pi.registerCommand("bgjob", {
    description: "Show, follow, or stop background jobs",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const kill = /^kill(?:\s+(.+))?$/i.exec(trimmed);
      if (kill) {
        const raw = kill[1]?.trim();
        if (!raw) {
          ctx.ui.notify("Usage: /bgjob kill <id>", "info");
          return;
        }
        const job = jobs.get(normalizeId(raw));
        if (!job) {
          ctx.ui.notify(`No background job ${raw}.`, "warning");
          return;
        }
        if (job.status !== "running") {
          ctx.ui.notify(`${job.id} already finished (${state(job)}).`, "info");
          return;
        }
        killJob(job);
        ctx.ui.notify(`Stopped ${job.id} (${job.name}).`, "info");
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify("Background jobs are only shown in interactive mode.", "info");
        return;
      }
      // In RPC and JSON mode `custom()` returns undefined: there is no terminal to render a viewer.
      // Report the state instead of opening a screen that would never appear.
      if (ctx.mode !== "tui") {
        const rows = [...jobs.values()].map(
          (job) => `${job.id} ${job.name} · ${state(job)} · ${elapsed(job)}`,
        );
        ctx.ui.notify(rows.length ? rows.join("\n") : "No background jobs in this session.", "info");
        return;
      }

      if (!jobs.size) {
        ctx.ui.notify("No background jobs in this session.", "info");
        return;
      }

      let job: Job | undefined;
      if (trimmed) {
        job = jobs.get(normalizeId(trimmed));
        if (!job) {
          ctx.ui.notify(`No background job ${trimmed}.`, "warning");
          return;
        }
      } else if (jobs.size === 1) {
        job = [...jobs.values()][0];
      } else {
        const listed = [...jobs.values()];
        const idWidth = Math.max(...listed.map((entry) => entry.id.length));
        const nameWidth = Math.max(...listed.map((entry) => entry.name.length));
        const options = listed.map(
          (entry) => `${entry.id.padEnd(idWidth)} ${entry.name.padEnd(nameWidth)} · ${state(entry)} · ${elapsed(entry)}`,
        );
        const choice = await ctx.ui.select("Background jobs", options);
        if (choice === undefined) return;
        job = listed[options.indexOf(choice)];
        if (!job) return;
      }

      await view(job, ctx);
    },
  });
}
