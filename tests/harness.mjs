/**
 * Headless tests for pi-bg-job. No Pi, no tokens, no network.
 *
 *   node tests/harness.mjs
 *
 * The extension imports three host packages. They are replaced here by stubs that re-export the
 * real helpers from the installed Pi, so the shell resolution and the ANSI stripping under test are
 * the ones Pi itself uses. Everything else (the fake `pi`, the fake `ctx`) is local.
 */
import assert from "node:assert";
import { registerHooks } from "node:module";
import { spawnSync } from "node:child_process";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const tmp = join(root, ".dev", "tmp");
const agentDir = join(tmp, "agent");

/**
 * The node_modules directory of a Pi installation, whose real helpers this harness borrows.
 * Resolved in order: an explicit override, a local `npm install`, then the newest release Pi
 * itself installed. No machine-specific path is baked in.
 */
function findPiModules() {
  const override = process.env.PI_INSTALL;
  if (override) return override;

  try {
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const marker = `${sep}node_modules${sep}`;
    const at = entry.lastIndexOf(marker);
    if (at !== -1) return entry.slice(0, at + marker.length - 1);
  } catch {
    // Not installed locally; fall through to the releases Pi installed.
  }

  const releases = join(homedir(), ".pi", "agent", "install", "releases");
  try {
    const found = readdirSync(releases)
      .filter((name) => existsSync(join(releases, name, "node_modules", "@earendil-works", "pi-coding-agent")))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (found.length) return join(releases, found[found.length - 1], "node_modules");
  } catch {
    // No Pi installation in the default location.
  }

  throw new Error(
    "Cannot find a Pi installation. Set PI_INSTALL to the node_modules directory of one, for example ~/.pi/agent/install/releases/<version>/node_modules.",
  );
}

const PI = findPiModules();

const fileUrl = (path) => pathToFileURL(path).href;
const shellModule = fileUrl(join(PI, "@earendil-works/pi-coding-agent/dist/utils/shell.js"));
const configModule = fileUrl(join(PI, "@earendil-works/pi-coding-agent/dist/config.js"));
const tuiUtils = fileUrl(join(PI, "@earendil-works/pi-tui/dist/utils.js"));
const tuiKeys = fileUrl(join(PI, "@earendil-works/pi-tui/dist/keys.js"));

const stubs = {
  "@earendil-works/pi-coding-agent": `
    export { getShellConfig, SHELL_COMMAND_ENV_VAR } from ${JSON.stringify(shellModule)};
    export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR || ${JSON.stringify(agentDir)};
  `,
  "@earendil-works/pi-tui": `
    export { stripTerminalSequences, truncateToWidth } from ${JSON.stringify(tuiUtils)};
    export { Key, matchesKey } from ${JSON.stringify(tuiKeys)};
  `,
  typebox: `
    const pass = (options) => options ?? {};
    export const Type = { Object: pass, String: pass, Number: pass, Optional: pass };
  `,
  /** Headless stand-in for the optional peer `pi-confinement-core`.
   *
   * Node refuses to strip types of `.ts` files shipped under `node_modules`, so the real
   * package cannot be loaded by `node tests/harness.mjs`; it is stubbed here. The extension
   * only imports it when `confinementLevel` is not "none". At level "policy" the real
   * provider is an advisory pass-through (same command and args, `describe: "policy"`),
   * and the kernel level names itself "srt (fs+net)" — this stub mirrors that contract so
   * the extension's sandbox wiring (startJob wrap, level in the wake message and widget,
   * kill of the wrapper, shutdown teardown) is exercised for real.
   *
   * loadPolicy returns the default advisory policy (no sandbox.json exists in the harness
   * tmp dir), and probePolicy reports ok so the extension proceeds to wrap spawns.
   */
  "pi-confinement-core": `
    export async function loadPolicy(cwd) {
      return {
        level: "none",
        allowRead: [],
        allowWrite: [],
        denyRead: [],
        denyWrite: [],
        deniedDomains: [],
        allowedDomains: [],
        allowedCommands: [],
        env: {},
        denyEnv: [
          "*TOKEN*", "*KEY*", "*SECRET*", "*PASSWORD*",
          "AWS_*", "GITHUB_*", "HEROKU_*",
        ],
        cwd: cwd ?? process.cwd(),
      };
    }
    export async function probePolicy(policy) {
      return { ok: true, level: policy.level };
    }
    export async function wrapSpawn(spec, policy) {
      return { ...spec, describe: policy.level === "kernel" ? "srt (fs+net)" : "policy" };
    }
    export async function shutdown() {}
  `,
  /** Headless stand-in for the optional peer `pi-confinement` (the extension package).
   *
   * `pi-bg-job` imports utility functions from `pi-confinement` when the package is
   * installed: `pathAllowed` for advisory cwd checks, `runCanary` to prove confinement
   * actually enforces, `pickDeniedPath`/`pickDeniedDomain` for canary targets. Node
   * refuses to strip types of `.ts` files under `node_modules`, so the real package
   * cannot be loaded by `node tests/harness.mjs`; it is stubbed here.
   *
   * The stub mirrors the advisory contract: `pathAllowed` allows everything (no deny
   * rules configured), `runCanary` reports PASS (confinement works), and the pick
   * functions return plausible targets. This exercises the extension's optional-import
   * wiring and graceful degradation when `pi-confinement` is absent.
   */
  "pi-confinement": `
    export function pathAllowed(path, policy, ctx) {
      return process.env.PI_TEST_CONFINEMENT_PATH_DENY !== "1";
    }
    export async function runCanary(policy, exec, opts) {
      if (process.env.PI_TEST_CONFINEMENT_CANARY_FAIL === "1") {
        return { pass: false, lines: [
          \`FAIL read \${opts.deniedPath}: allowed — READ_OK\`,
          \`FAIL net \${opts.deniedDomain}: reachable — NET_OK\`,
        ] };
      }
      return { pass: true, lines: [
        \`PASS read \${opts.deniedPath}: blocked\`,
        \`PASS net \${opts.deniedDomain}: blocked\`,
        \`PASS echo: ran\`,
        \`PASS shell echo: ran\`,
      ] };
    }
    export function pickDeniedPath(policy, home) {
      return home + "/.ssh/id_rsa";
    }
    export function pickDeniedDomain(policy) {
      return "example.invalid";
    }
  `,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs[specifier]) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("stub:")) {
      return { format: "module", source: stubs[url.slice(5)], shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check, timeout = 10_000, step = 25) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return true;
    await sleep(step);
  }
  return false;
};

/** Whether a pid is still running. On Windows the pid is an MSYS pid, so ask `ps -W`. */
const alive = async (pid) => {
  if (process.platform !== "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  const { getShellConfig } = await import("@earendil-works/pi-coding-agent");
  const shell = getShellConfig(process.env.PI_TEST_SHELL).shell;
  const out = spawnSync(shell, ["-c", "ps -W"], { encoding: "utf8" }).stdout ?? "";
  return out.split("\n").some((line) => Number(line.trim().split(/\s+/)[0]) === pid);
};

function makeContext() {
  const widgets = [];
  const notices = [];
  // The viewer is a custom screen: the fake keeps the component so a test can render and type at it.
  const custom = { component: undefined, closed: false, value: undefined, renders: 0 };
  const ctx = {
    cwd: tmp,
    hasUI: true,
    mode: "tui",
    widgets,
    notices,
    custom,
    selectCalls: [],
    selectPicker: undefined,
    ui: {
      setWidget(key, content) {
        widgets.push({ key, content });
      },
      notify(text, level) {
        notices.push({ text, level });
      },
      async select(_title, options) {
        ctx.selectCalls.push(options);
        return ctx.selectPicker ? ctx.selectPicker(options) : undefined;
      },
      async custom(factory) {
        // Pi returns undefined outside the TUI (docs/rpc-extension-ui.md), so the fake does too.
        if (ctx.mode !== "tui") return undefined;
        const tui = {
          terminal: { rows: 24, columns: 80 },
          requestRender() {
            custom.renders++;
          },
        };
        const theme = { fg: (_color, text) => text };
        const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
        let finish = () => {};
        const closed = new Promise((resolve) => {
          finish = resolve;
        });
        custom.component = factory(tui, theme, keybindings, (value) => {
          custom.closed = true;
          custom.value = value;
          finish(value);
        });
        await closed;
        custom.component.dispose?.();
        return custom.value;
      },
    },
  };
  return ctx;
}

function makePi(ctx) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const messages = [];
  return {
    handlers,
    tools,
    commands,
    messages,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
    getSettings() {
      return { shellPath: process.env.PI_TEST_SHELL, confinementLevel: process.env.PI_TEST_CONFINEMENT };
    },
    async emit(event, payload = {}) {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
    async call(name, params) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(`call-${name}`, params, undefined, undefined, ctx);
    },
  };
}

/** The extension factory, loaded once. */
let factoryPromise;
const loadFactory = () =>
  (factoryPromise ??= import(pathToFileURL(join(root, "index.ts")).href).then((module) => module.default));

/** A fresh extension instance: the factory keeps all of its state in its own closure. */
async function boot() {
  const factory = await loadFactory();
  const ctx = makeContext();
  const pi = makePi(ctx);
  factory(pi);
  await pi.emit("session_start", { reason: "startup" });
  return { pi, ctx };
}

/** Boot an instance on an existing fake pi, so a test can register another extension first. */
async function bootOn(pi, ctx) {
  const factory = await loadFactory();
  factory(pi);
  await pi.emit("session_start", { reason: "startup" });
  return { pi, ctx };
}

const text = (result) => result.content.map((part) => part.text ?? "").join("\n");
const widgetRows = (ctx) => ctx.widgets.map((entry) => entry.content);

let failures = 0;
async function scenario(name, run) {
  try {
    await run();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name}`);
    console.log(`      ${String(error?.message ?? error).split("\n").join("\n      ")}`);
  }
}

rmSync(agentDir, { recursive: true, force: true });
mkdirSync(agentDir, { recursive: true });

await scenario("1. a short command returns inline and never wakes", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", { command: "echo hi" });
  assert.match(text(result), /finished in \d+s: exit 0/);
  assert.match(text(result), /hi/);
  await sleep(400);
  assert.equal(pi.messages.length, 0, "no wake-up for a job that finished inline");
});

await scenario("2. a long job wakes once with the exit code and the tail", async () => {
  const { pi } = await boot();
  const started = await pi.call("bgjob_run", { command: "sleep 3.2; echo done", name: "slow" });
  assert.match(text(started), /Started job1 \(slow\)/);
  assert.match(text(started), /Do not poll/);
  assert.ok(await waitFor(() => pi.messages.length > 0, 8000), "a wake-up arrives");
  await sleep(400);
  assert.equal(pi.messages.length, 1, "exactly one wake-up");
  const body = pi.messages[0].message.content;
  assert.match(body, /job1 \(slow\) finished: exit 0/);
  assert.match(body, /done/);
  assert.equal(pi.messages[0].options.triggerTurn, true);
});

await scenario("3. a failing job reports its exit code", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "sleep 3.2; exit 3" });
  assert.ok(await waitFor(() => pi.messages.length > 0, 8000), "a wake-up arrives");
  assert.match(pi.messages[0].message.content, /finished: exit 3/);
});

await scenario("4. bgjob_kill stops the job and its children, and does not wake", async () => {
  const { pi } = await boot();
  const marker = join(tmp, "kill-marker.txt");
  rmSync(marker, { force: true });
  await pi.call("bgjob_run", { command: `sleep 30; echo alive > ${JSON.stringify(marker)}` });
  const killed = await pi.call("bgjob_kill", { id: "job1" });
  assert.match(text(killed), /Stopped job1/);
  await sleep(1200);
  assert.equal(pi.messages.length, 0, "no wake-up for a job the user stopped");
  assert.throws(() => readFileSync(marker), "the child never reached its second command");
  const status = await pi.call("bgjob_status", { id: "job1" });
  assert.match(text(status), /killed/);
});

await scenario("5. jobs that finish together are reported in one message", async () => {
  const { pi } = await boot();
  // Started together, so they finish together: awaiting one bgjob_run before the next would stagger them.
  await Promise.all([
    pi.call("bgjob_run", { command: "sleep 3.1; echo a", name: "a" }),
    pi.call("bgjob_run", { command: "sleep 3.15; echo b", name: "b" }),
  ]);
  assert.ok(await waitFor(() => pi.messages.length > 0, 10_000), "a wake-up arrives");
  await sleep(500);
  assert.equal(pi.messages.length, 1, "one message for both jobs");
  const body = pi.messages[0].message.content;
  assert.match(body, /job1 \(a\)/);
  assert.match(body, /job2 \(b\)/);
});

await scenario("6. a result that lands while the agent works waits for agent_settled", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo late" });
  const done = await waitFor(async () => /exit 0/.test(text(await pi.call("bgjob_status", { id: "job1" }))), 10_000);
  assert.ok(done, "the job finished");
  await sleep(400);
  assert.equal(pi.messages.length, 0, "nothing is sent while the agent is busy");
  await pi.emit("agent_settled", { aborted: false });
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].options.triggerTurn, true);
});

await scenario("7. after an abort the result is delivered without starting a turn", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo quiet" });
  const done = await waitFor(async () => /exit 0/.test(text(await pi.call("bgjob_status", { id: "job1" }))), 10_000);
  assert.ok(done, "the job finished");
  await pi.emit("agent_settled", { aborted: true });
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].options.triggerTurn, false);
});

await scenario("8. the memory ring keeps the tail, the log file keeps everything", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", { command: "seq 1 5000" });
  const body = text(result);
  assert.match(body, /5000/);
  assert.ok(!body.includes("\n1\n"), "the first line is not in the tail");
  const logPath = /log: (.+)/.exec(body)?.[1]?.trim();
  assert.ok(logPath, "the result names the log file");
  // The log is written through a stream, so it settles a moment after the job is reported.
  const complete = await waitFor(() => {
    try {
      return readFileSync(logPath, "utf8").trim().split("\n").length === 5000;
    } catch {
      return false;
    }
  }, 3000);
  assert.ok(complete, "the log file holds every line");
});

await scenario("9. an unknown id is an error, not a crash", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_status", { id: "job99" });
  assert.equal(result.isError, true);
  assert.match(text(result), /No background job job99/);
});

await scenario("10. session_shutdown kills every job and clears the widget", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30" });
  await pi.emit("session_shutdown", { reason: "quit" });
  await sleep(600);
  assert.equal(pi.messages.length, 0, "no wake-up after shutdown");
  assert.equal(widgetRows(ctx).at(-1), undefined, "the widget is cleared");
});

await scenario("11. the widget shows a running job and stops redrawing when none is left", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30", name: "server" });
  const rows = widgetRows(ctx).filter(Array.isArray).at(-1);
  assert.ok(rows?.some((row) => row.includes("job1 server")), `a row for job1, got ${JSON.stringify(rows)}`);
  await pi.call("bgjob_kill", { id: "job1" });
  await sleep(300);
  const before = ctx.widgets.length;
  await sleep(1500);
  assert.equal(ctx.widgets.length, before, "no ticker is left running");
});

await scenario("12. a broken shell path is reported, not thrown", async () => {
  process.env.PI_TEST_SHELL = join(tmp, "no-such-shell");
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", { command: "echo hi" });
  delete process.env.PI_TEST_SHELL;
  assert.equal(result.isError, true);
  assert.match(text(result), /Could not start the job/);
});

await scenario("13. /bgjob says so when there is nothing to show", async () => {
  const { pi, ctx } = await boot();
  const command = pi.commands.get("bgjob");
  assert.ok(command, "/bgjob is registered");
  await command.handler("", { ...ctx, hasUI: true });
  assert.match(ctx.notices.at(-1).text, /No background jobs/);
});

await scenario("14. ANSI escapes and carriage returns never reach the model", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", {
    command: "printf '\\033[31mred\\033[0m\\r\\033[32mgreen\\033[0m\\n'",
    name: "ansi",
  });
  const body = text(result);
  assert.ok(!body.includes("\u001b"), "no escape bytes");
  assert.match(body, /green/);
  assert.ok(!body.includes("red"), "only the last carriage-return state survives");
});

await scenario("15. finished jobs are capped so their buffers cannot pile up", async () => {
  const { pi } = await boot();
  for (let i = 0; i < 22; i++) await pi.call("bgjob_run", { command: `echo job${i}` });
  const listed = text(await pi.call("bgjob_status", {}));
  const ids = listed.split("\n").filter(Boolean);
  assert.ok(ids.length <= 20, `at most 20 finished jobs are kept, got ${ids.length}`);
  assert.match(listed, /job22/, "the newest job is still there");
  assert.ok(!listed.includes("job1 "), "the oldest job was dropped");
});

await scenario("16. a running job costs almost no CPU", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "sleep 5", name: "idle" });
  const before = process.cpuUsage();
  await sleep(4000);
  const used = process.cpuUsage(before);
  const ms = (used.user + used.system) / 1000;
  await pi.call("bgjob_kill", { id: "job1" });
  // The redraw ticker fires four times in this window. A runaway loop would spend ~4000 ms here.
  assert.ok(ms < 300, `the extension used ${ms.toFixed(1)} ms of CPU over 4 s`);
  console.log(`      measured: ${ms.toFixed(1)} ms of CPU over 4 s with one job running`);
});

await scenario("17. /bgjob renders the job's output and closes on q", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30; echo never", name: "server" });
  const opened = pi.commands.get("bgjob").handler("", ctx);
  assert.ok(await waitFor(() => ctx.custom.component, 2000), "the viewer opened");
  const lines = ctx.custom.component.render(80);
  assert.ok(lines.some((line) => line.includes("job1")), `the header names the job: ${JSON.stringify(lines)}`);
  assert.ok(lines.some((line) => line.includes("q close")), "the footer lists the keys");
  ctx.custom.component.handleInput("q");
  await opened;
  assert.equal(ctx.custom.closed, true, "q closes the viewer");
  await pi.call("bgjob_kill", { id: "job1" });
});

await scenario("18. x twice in the viewer stops the job", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30", name: "server" });
  const opened = pi.commands.get("bgjob").handler("job1", ctx);
  assert.ok(await waitFor(() => ctx.custom.component, 2000), "the viewer opened");
  ctx.custom.component.handleInput("x");
  assert.match(ctx.custom.component.render(80).at(-1), /press x again/, "the first x asks for confirmation");
  ctx.custom.component.handleInput("x");
  await sleep(300);
  assert.match(text(await pi.call("bgjob_status", { id: "job1" })), /killed/);
  ctx.custom.component.handleInput("q");
  await opened;
});

await scenario("19. the viewer stops refreshing once it is closed", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30", name: "server" });
  const opened = pi.commands.get("bgjob").handler("job1", ctx);
  assert.ok(await waitFor(() => ctx.custom.component, 2000), "the viewer opened");
  await sleep(1200);
  assert.ok(ctx.custom.renders > 0, "the open viewer refreshes itself");
  ctx.custom.component.handleInput("q");
  await opened;
  const after = ctx.custom.renders;
  await sleep(1500);
  assert.equal(ctx.custom.renders, after, "no refresh timer survives the close");
  await pi.call("bgjob_kill", { id: "job1" });
});

await scenario("20. a wake-up waits for an open dialog to close", async () => {
  const { pi } = await boot();
  await pi.emit("ui_prompt_start", { kind: "custom" });
  await pi.call("bgjob_run", { command: "sleep 3.1; echo behind" });
  const done = await waitFor(async () => /exit 0/.test(text(await pi.call("bgjob_status", { id: "job1" }))), 10_000);
  assert.ok(done, "the job finished");
  await sleep(400);
  assert.equal(pi.messages.length, 0, "nothing is sent while a dialog is open");
  await pi.emit("ui_prompt_end", { kind: "custom" });
  assert.equal(pi.messages.length, 1, "the result is delivered when the dialog closes");
  assert.equal(pi.messages[0].options.triggerTurn, true);
});

await scenario("21. /bgjob lists several jobs and opens the one that was picked", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30", name: "first" });
  await pi.call("bgjob_run", { command: "sleep 30", name: "second" });
  ctx.selectPicker = (options) => options.find((option) => option.includes("job2"));
  const opened = pi.commands.get("bgjob").handler("", ctx);
  assert.ok(await waitFor(() => ctx.custom.component, 2000), "the viewer opened");
  const listed = ctx.selectCalls[0];
  assert.equal(listed.length, 2, "both jobs are listed");
  assert.ok(listed.some((option) => option.includes("job1 first")), "the first job is listed");
  const lines = ctx.custom.component.render(80);
  assert.ok(lines.some((line) => line.includes("job2")), `the picked job is shown: ${JSON.stringify(lines[0])}`);
  assert.ok(!lines.some((line) => line.includes("job1 first")), "the other job is not shown");
  ctx.custom.component.handleInput("q");
  await opened;
  await pi.call("bgjob_kill", { id: "job1" });
  await pi.call("bgjob_kill", { id: "job2" });
});

await scenario("22. a job that finishes after an abort does not start a turn", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo after-abort" });
  // The user pressed Escape while the job was still running.
  await pi.emit("agent_settled", { aborted: true });
  assert.ok(await waitFor(() => pi.messages.length > 0, 6000), "the result is delivered");
  assert.equal(pi.messages[0].options.triggerTurn, false, "an Escape is not undone by a job finishing");
  assert.match(pi.messages[0].message.content, /after-abort/);
});

await scenario("23. agent_settled does not deliver behind an open dialog", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.emit("ui_prompt_start", { kind: "custom" });
  await pi.call("bgjob_run", { command: "sleep 3.1; echo behind-dialog" });
  const done = await waitFor(async () => /exit 0/.test(text(await pi.call("bgjob_status", { id: "job1" }))), 6000);
  assert.ok(done, "the job finished while the dialog was open");
  await pi.emit("agent_settled", { aborted: false });
  await sleep(400);
  assert.equal(pi.messages.length, 0, "nothing is sent behind the dialog");
  await pi.emit("ui_prompt_end", { kind: "custom" });
  assert.equal(pi.messages.length, 1, "the result is delivered when the dialog closes");
  assert.equal(pi.messages[0].options.triggerTurn, true);
});

await scenario("24. killed jobs are capped like finished ones", async () => {
  const { pi } = await boot();
  for (let i = 0; i < 13; i++) await pi.call("bgjob_run", { command: `echo done${i}` });
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => pi.call("bgjob_run", { command: "sleep 30", name: `kill${i}` })),
  );
  await Promise.all(Array.from({ length: 8 }, (_, i) => pi.call("bgjob_kill", { id: `job${14 + i}` })));
  const listed = text(await pi.call("bgjob_status", {})).split("\n").filter(Boolean);
  assert.ok(listed.length <= 20, `at most 20 jobs are kept, got ${listed.length}`);
  assert.match(listed.join("\n"), /job21/, "the newest killed job is still there");
  assert.ok(!listed.some((line) => line.startsWith("job1 ")), "the oldest job was dropped");
});

await scenario("25. a multi-byte character split across writes survives", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", {
    command: "printf '\\xe2'; sleep 0.15; printf '\\x9c\\x93\\n'",
    name: "utf8",
  });
  const body = text(result);
  assert.match(body, /✓/, `the character survived: ${JSON.stringify(body)}`);
  assert.ok(!body.includes("\uFFFD"), "no replacement character");
});

await scenario("26. a single huge line cannot grow the ring without bound", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", {
    command: "node -e \"process.stdout.write('x'.repeat(2000000))\"",
    name: "huge-line",
  });
  const body = text(result);
  assert.ok(body.length < 300_000, `the tail is bounded, got ${body.length} characters`);
});

await scenario("27. bgjob_status with a non-finite line count falls back to the default", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "seq 1 100" });
  const result = await pi.call("bgjob_status", { id: "job1", lines: Number.NaN });
  const lines = text(result).split("\n");
  assert.ok(lines.length <= 42, `at most 40 output lines, got ${lines.length - 2}`);
  assert.match(text(result), /100/);
});

await scenario("28. session_start kills a job left running", async () => {
  const { pi } = await boot();
  const marker = join(tmp, "session-start-marker.txt");
  rmSync(marker, { force: true });
  await pi.call("bgjob_run", { command: `sleep 3.5; echo alive > ${JSON.stringify(marker)}` });
  await pi.emit("session_start", { reason: "reload" });
  await sleep(1500);
  assert.throws(() => readFileSync(marker), "the job was killed by the new session");
  assert.match(text(await pi.call("bgjob_status", {})), /No background jobs/);
});

await scenario("29. an escape sequence split across writes never leaks", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", {
    command: "printf '\\033'; sleep 0.15; printf '[31mred\\033[0m\\n'",
    name: "ansi-split",
  });
  const body = text(result);
  assert.ok(!body.includes("\u001b"), "no escape byte");
  assert.ok(!body.includes("[31m"), "no literal sequence text");
  assert.match(body, /red/);
});

await scenario("30. bgjob_run refuses the ninth job", async () => {
  const { pi } = await boot();
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => pi.call("bgjob_run", { command: "sleep 30", name: `job${i}` })),
  );
  const refused = await pi.call("bgjob_run", { command: "echo ninth" });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /8 jobs are already running/);
  assert.match(text(refused), /bgjob_kill/);
  await Promise.all(Array.from({ length: 8 }, (_, i) => pi.call("bgjob_kill", { id: `job${i + 1}` })));
});

await scenario("31. /bgjob kill stops a job without opening the viewer", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30", name: "server" });
  await pi.commands.get("bgjob").handler("kill job1", ctx);
  assert.match(ctx.notices.at(-1).text, /Stopped job1/);
  assert.equal(ctx.custom.component, undefined, "the viewer did not open");
  assert.match(text(await pi.call("bgjob_status", { id: "job1" })), /killed/);
  const again = await pi.call("bgjob_kill", { id: "job1" });
  assert.match(text(again), /already finished \(killed\)/);
});

await scenario("32. bgjob_run with an empty command is an error", async () => {
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", { command: "   " });
  assert.equal(result.isError, true);
  assert.match(text(result), /non-empty command/);
});

await scenario("33. bgjob_status clamps the line count", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "seq 1 300" });
  const many = text(await pi.call("bgjob_status", { id: "job1", lines: 1000 })).split("\n");
  assert.ok(many.length <= 202, `at most 200 output lines, got ${many.length - 2}`);
  assert.match(many.join("\n"), /300/);
  const one = text(await pi.call("bgjob_status", { id: "job1", lines: 0 })).split("\n");
  assert.equal(one.length, 3, "one output line plus the header and the log line");
  assert.match(one.join("\n"), /300/);
});

await scenario("34. the widget folds many running jobs into a count", async () => {
  const { pi, ctx } = await boot();
  await Promise.all(
    Array.from({ length: 4 }, (_, i) => pi.call("bgjob_run", { command: "sleep 30", name: `job${i}` })),
  );
  const rows = widgetRows(ctx).filter(Array.isArray).at(-1);
  assert.equal(rows.length, 1, `one folded row, got ${JSON.stringify(rows)}`);
  assert.match(rows[0], /4 jobs/);
  await Promise.all(Array.from({ length: 4 }, (_, i) => pi.call("bgjob_kill", { id: `job${i + 1}` })));
});

await scenario("35. the viewer scrolls and follows the tail", async () => {
  const { pi, ctx } = await boot();
  await pi.call("bgjob_run", { command: "for i in $(seq 1 100); do echo line$i; done", name: "scroll" });
  const opened = pi.commands.get("bgjob").handler("job1", ctx);
  assert.ok(await waitFor(() => ctx.custom.component, 2000), "the viewer opened");
  const render = () => ctx.custom.component.render(80).join("\n");
  assert.match(render(), /line100/, "the tail is shown first");
  assert.ok(!render().includes("line88"), "the first page starts at line89");
  ctx.custom.component.handleInput("\u001b[A"); // up
  assert.match(render(), /line88/, "up moves one line back");
  assert.ok(!render().includes("line100"), "the last line scrolled out");
  ctx.custom.component.handleInput("\u001b[A"); // up
  assert.match(render(), /line87/, "a second up moves again");
  ctx.custom.component.handleInput("\u001b[B"); // down
  assert.ok(!render().includes("line87"), "down moves forward again");
  ctx.custom.component.handleInput("\u001b[F"); // end
  assert.match(render(), /line100/, "end follows the tail");
  ctx.custom.component.handleInput("\u001b[5~"); // page up
  assert.match(render(), /line77/, "page up moves a page back");
  assert.ok(!render().includes("line100"), "the tail is out of view");
  ctx.custom.component.handleInput("\u001b[6~"); // page down
  assert.match(render(), /line100/, "page down returns to the tail");
  ctx.custom.component.handleInput("q");
  await opened;
});

await scenario("36. a new run clears the quiet flag", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo first" });
  await pi.emit("agent_settled", { aborted: true });
  assert.ok(await waitFor(() => pi.messages.length === 1, 6000), "the first result arrives");
  assert.equal(pi.messages[0].options.triggerTurn, false, "after an abort the result is quiet");
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo second" });
  await pi.emit("agent_settled", { aborted: false });
  assert.ok(await waitFor(() => pi.messages.length === 2, 6000), "the second result arrives");
  assert.equal(pi.messages[1].options.triggerTurn, true, "a new run clears the quiet flag");
});

await scenario("37. namespaced tools and command do not shadow a subagent or background extension", async () => {
  const ctx = makeContext();
  const pi = makePi(ctx);
  // Another extension loaded first: pi-subagents' subagent and bg_wait, and
  // pi-background-tasks' bg_status and bg_kill.
  for (const name of ["subagent", "bg_wait", "bg_status", "bg_kill"]) {
    pi.registerTool({
      name,
      label: name,
      description: name,
      parameters: {},
      async execute() {
        return { content: [], details: {} };
      },
    });
  }
  pi.registerCommand("bg", { description: "another extension", handler: async () => {} });
  await bootOn(pi, ctx);
  for (const name of ["subagent", "bg_wait", "bg_status", "bg_kill"]) {
    assert.ok(pi.tools.has(name), `${name} from the other extension is still registered`);
  }
  for (const name of ["bgjob_run", "bgjob_status", "bgjob_kill"]) {
    assert.ok(pi.tools.has(name), `${name} is registered`);
  }
  assert.ok(!pi.tools.has("bg_run"), "no bg_run");
  assert.equal(pi.tools.get("bg_status").description, "bg_status", "bg_status belongs to the other extension");
  assert.ok(pi.commands.has("bg"), "the other extension's /bg command is still registered");
  assert.ok(pi.commands.has("bgjob"), "/bgjob is registered");
});

await scenario("38. an in-process subagent session does not kill the parent's jobs", async () => {
  const parent = await boot();
  await parent.pi.call("bgjob_run", { command: "sleep 30", name: "parent" });
  // A subagent extension creates a child session in the same process. It gets its own extension
  // instance, so its session_start/session_shutdown must not touch the parent's jobs.
  const child = await boot();
  await child.pi.call("bgjob_run", { command: "sleep 30", name: "child" });
  await child.pi.emit("session_shutdown", { reason: "quit" });
  await sleep(300);
  assert.match(text(await parent.pi.call("bgjob_status", { id: "job1" })), /running/);
  assert.match(text(await child.pi.call("bgjob_status", {})), /No background jobs/);
  await parent.pi.call("bgjob_kill", { id: "job1" });
});

await scenario("39. a job does not inherit a subagent's temporary environment", async () => {
  process.env.PI_BG_JOB_PROBE = "parent";
  const { pi } = await boot();
  // pi-subagents applies processEnv to process.env while it starts a child session.
  process.env.PI_BG_JOB_PROBE = "child";
  const result = await pi.call("bgjob_run", { command: 'printf "%s" "$PI_BG_JOB_PROBE"' });
  delete process.env.PI_BG_JOB_PROBE;
  assert.match(text(result), /parent/);
  assert.ok(!text(result).includes("child"), "the child's temporary value did not leak");
});

await scenario("40. a job does not inherit stale session metadata", async () => {
  process.env.PI_SESSION_ID = "stale-session";
  const { pi } = await boot();
  const result = await pi.call("bgjob_run", { command: 'printf "%s" "${PI_SESSION_ID:-unset}"' });
  delete process.env.PI_SESSION_ID;
  assert.match(text(result), /unset/);
});

await scenario("41. a temporary agent-dir change does not move the job log", async () => {
  const first = join(tmp, "agent-first");
  const second = join(tmp, "agent-second");
  process.env.PI_CODING_AGENT_DIR = first;
  const { pi } = await boot();
  process.env.PI_CODING_AGENT_DIR = second;
  const result = await pi.call("bgjob_run", { command: "echo hi" });
  delete process.env.PI_CODING_AGENT_DIR;
  const logPath = /log: (.+)/.exec(text(result))?.[1]?.trim();
  assert.ok(logPath?.startsWith(first), `the log stays under the session's agent dir, got ${logPath}`);
  assert.ok(!logPath?.startsWith(second), "the temporary agent dir was not used");
});

await scenario("42. a dialog opened while idle keeps blocking wakes across a run start", async () => {
  const { pi } = await boot();
  // A subagent extension opens a fleet view from a command, then starts a run from it.
  await pi.emit("ui_prompt_start", { kind: "custom" });
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo behind-view" });
  const done = await waitFor(async () => /exit 0/.test(text(await pi.call("bgjob_status", { id: "job1" }))), 6000);
  assert.ok(done, "the job finished");
  await pi.emit("agent_settled", { aborted: false });
  await sleep(400);
  assert.equal(pi.messages.length, 0, "nothing is sent behind the view");
  await pi.emit("ui_prompt_end", { kind: "custom" });
  assert.equal(pi.messages.length, 1, "the result is delivered when the view closes");
});

await scenario("43. a lost dialog end from a run is cleared by the next run start", async () => {
  const { pi } = await boot();
  await pi.emit("agent_start", {});
  await pi.emit("ui_prompt_start", { kind: "confirm" });
  // The dialog's end is lost.
  await pi.emit("agent_settled", { aborted: false });
  await pi.emit("agent_start", {});
  await pi.call("bgjob_run", { command: "sleep 3.1; echo after-lost-end" });
  await pi.emit("agent_settled", { aborted: false });
  assert.ok(await waitFor(() => pi.messages.length === 1, 6000), "the result is delivered");
});

await scenario("44. the tools run sequentially so they cannot race a subagent launch", async () => {
  const { pi } = await boot();
  for (const name of ["bgjob_run", "bgjob_status", "bgjob_kill"]) {
    assert.equal(pi.tools.get(name).executionMode, "sequential", `${name} is sequential`);
  }
});

await scenario("45. the old bg1 spelling still resolves", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "sleep 30" });
  assert.match(text(await pi.call("bgjob_status", { id: "bg1" })), /job1/);
  await pi.call("bgjob_kill", { id: "bg1" });
});

await scenario("46. bgjob_kill reaches a grandchild the shell does not own", async () => {
  const { pi } = await boot();
  const pidFile = join(tmp, "grandchild.pid");
  rmSync(pidFile, { force: true });
  // `sleep` is a child of the shell, not of the process this extension spawned. On Windows a Git
  // Bash shell is re-parented to init, so `taskkill /T` on the spawned process misses it.
  await pi.call("bgjob_run", { command: `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait` });
  assert.ok(await waitFor(() => existsSync(pidFile), 5000), "the grandchild wrote its pid");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isFinite(pid) && pid > 0, "the pid is a number");
  await pi.call("bgjob_kill", { id: "job1" });
  assert.ok(await waitFor(async () => !(await alive(pid)), 5000), `the grandchild ${pid} is gone`);
});

await scenario("47. /bgjob reports state instead of opening a viewer without a terminal", async () => {
  const { pi, ctx } = await boot();
  ctx.mode = "rpc";
  await pi.call("bgjob_run", { command: "sleep 30", name: "rpc-job" });
  await pi.commands.get("bgjob").handler("", ctx);
  assert.equal(ctx.custom.component, undefined, "no viewer is opened in RPC mode");
  assert.ok(
    ctx.notices.some((notice) => /job1 rpc-job · running/.test(notice.text)),
    "the job list is reported as a notice",
  );
  await pi.call("bgjob_kill", { id: "job1" });
});

await scenario("48. sandboxed job wakes with its level; kill reaches grandchild through wrapper", async () => {
  process.env.PI_TEST_CONFINEMENT = "policy";
  try {
    const { pi } = await boot();
    const pidFile = join(tmp, "sandbox-grandchild.pid");
    rmSync(pidFile, { force: true });

    // Job 1: runs longer than the 3 s fast path, so it is reported through a wake-up that
    // must carry the sandbox level.
    await pi.call("bgjob_run", { command: "sleep 4", name: "sg1" });
    assert.ok(await waitFor(() => pi.messages.length > 0, 15000), "a wake-up arrives");
    assert.match(pi.messages[0].message.content, /sandbox: policy/, "the wake message names the sandbox level");

    // Job 2: spawns a grandchild and keeps running -> killJob reaches the grandchild.
    await pi.call("bgjob_run", { command: `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait`, name: "sg2" });
    assert.ok(await waitFor(() => existsSync(pidFile), 5000), "the grandchild wrote its pid");
    const pid2 = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isFinite(pid2) && pid2 > 0, "the pid is a number");
    await pi.call("bgjob_kill", { id: "job2" });
    assert.ok(await waitFor(async () => !(await alive(pid2)), 5000), `the grandchild ${pid2} is gone`);
    assert.match(text(await pi.call("bgjob_status", { id: "job2" })), /killed/, "job2 is killed");
  } finally {
    delete process.env.PI_TEST_CONFINEMENT;
  }
});

await scenario("49. bgjob_confinement_status reports the active level and policy", async () => {
  process.env.PI_TEST_CONFINEMENT = "policy";
  try {
    const { pi } = await boot();
    const result = await pi.call("bgjob_confinement_status", {});
    const text = result.content.map((part) => part.text ?? "").join("\n");
    assert.match(text, /level: policy/, "reports the active confinement level");
    assert.match(text, /core: available/, "reports the core is available");
    assert.match(text, /policy cwd:/, "reports the policy cwd");
    assert.match(text, /denyEnv:/, "reports the denyEnv patterns");
  } finally {
    delete process.env.PI_TEST_CONFINEMENT;
  }
});

await scenario("50. confinement stays none without a setting; core is not imported", async () => {
  // Without PI_TEST_CONFINEMENT the setting is undefined, so the extension stays at "none"
  // and never imports pi-confinement-core (zero runtime dependencies at the default level).
  const { pi } = await boot();
  const result = await pi.call("bgjob_confinement_status", {});
  const text = result.content.map((part) => part.text ?? "").join("\n");
  assert.match(text, /level: none/, "reports none when no confinement requested");
  assert.match(text, /core: not imported/, "does not import the core at the default level");
});

await scenario("51. bgjob_confinement_status reports pi-confinement extension and canary pass", async () => {
  process.env.PI_TEST_CONFINEMENT = "policy";
  try {
    const { pi } = await boot();
    const result = await pi.call("bgjob_confinement_status", {});
    const text = result.content.map((part) => part.text ?? "").join("\n");
    assert.match(text, /level: policy/, "reports the active confinement level");
    assert.match(text, /extension: available/, "reports pi-confinement extension is available");
    assert.match(text, /canary: pass/, "reports canary pass");
  } finally {
    delete process.env.PI_TEST_CONFINEMENT;
  }
});

await scenario("52. confinement refuses to start a job when canary fails", async () => {
  process.env.PI_TEST_CONFINEMENT = "policy";
  process.env.PI_TEST_CONFINEMENT_CANARY_FAIL = "1";
  try {
    const { pi } = await boot();
    const result = await pi.call("bgjob_run", { command: "sleep 2" });
    assert.equal(result.isError, true, "job start is refused when canary fails");
    assert.match(result.content[0].text, /canary failed/, "error mentions canary failure");
    // The status tool should report canary fail.
    const status = await pi.call("bgjob_confinement_status", {});
    const statusText = status.content.map((part) => part.text ?? "").join("\n");
    assert.match(statusText, /canary: fail/, "reports canary fail");
  } finally {
    delete process.env.PI_TEST_CONFINEMENT;
    delete process.env.PI_TEST_CONFINEMENT_CANARY_FAIL;
  }
});

await scenario("53. confinement refuses to start a job when cwd is outside policy", async () => {
  process.env.PI_TEST_CONFINEMENT = "policy";
  process.env.PI_TEST_CONFINEMENT_PATH_DENY = "1";
  try {
    const { pi } = await boot();
    const result = await pi.call("bgjob_run", { command: "sleep 2" });
    assert.equal(result.isError, true, "job start is refused when cwd is outside policy");
    assert.match(result.content[0].text, /cwd outside policy/, "error mentions cwd outside policy");
  } finally {
    delete process.env.PI_TEST_CONFINEMENT;
    delete process.env.PI_TEST_CONFINEMENT_PATH_DENY;
  }
});

await scenario("54. bgjob_status tells a polling model to stop and never wakes on status checks", async () => {
  const { pi } = await boot();
  await pi.call("bgjob_run", { command: "sleep 10", name: "slow" });
  // First status check succeeds.
  const first = await pi.call("bgjob_status", { id: "job1" });
  assert.equal(first.isError, undefined, "first status check is not an error");
  const firstBody = text(first);
  assert.match(firstBody, /running/, "the running job reports its state");
  // Rapid follow-up checks are refused with a poll-cooldown error.
  const second = await pi.call("bgjob_status", { id: "job1" });
  assert.equal(second.isError, true, "rapid re-check is refused");
  assert.match(text(second), /Do not poll/, "the refusal tells the model not to poll");
  const third = await pi.call("bgjob_status", { id: "job1" });
  assert.equal(third.isError, true, "a third rapid re-check is also refused");
  // Status checks on a running job must not wake the agent.
  assert.equal(pi.messages.length, 0, "status checks do not wake the agent");
  // Wait out the 2 s cooldown (STATUS_POLL_COOLDOWN_MS), then a check succeeds again.
  await sleep(2200);
  const after = await pi.call("bgjob_status", { id: "job1" });
  assert.equal(after.isError, undefined, "status check succeeds after cooldown");
  const body = text(after);
  assert.match(body, /running/, "the job is still running");
  assert.match(body, /do not call bgjob_status again/, "the model is told not to poll");
  // When the job finally finishes, exactly one wake-up arrives with the full result.
  assert.ok(await waitFor(() => pi.messages.length > 0, 13000), "the wake-up arrives");
  await sleep(400);
  assert.equal(pi.messages.length, 1, "exactly one wake-up");
  assert.match(pi.messages[0].message.content, /finished: exit 0/);
});

console.log(failures === 0 ? "\nall scenarios passed" : `\n${failures} scenario(s) failed`);
process.exit(failures === 0 ? 0 : 1);
