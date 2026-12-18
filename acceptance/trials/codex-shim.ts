// A Codex CLI stand-in for controlled trials, launched as `codex-shim.ts <directory> <args...>`
// by a generated `codex` wrapper. The factory gives Codex an explicit environment, so the shim
// reads its instructions from `<directory>/shim.json`, never from environment variables.
//
// Every call except `exec` goes to the real Codex CLI, so sign-in checks, isolation probes and
// factory-launched checks keep their real Seatbelt enforcement. Modes:
//   passthrough         `exec` also runs the real Codex; the shim records its process ID.
//   scripted            `exec` replays a prepared turn: workspace edits, then a handoff.
//   quota               `exec` runs the real Codex and injects a usage-limit error once it starts.
//   unconfined-sandbox  `codex sandbox` runs commands without Seatbelt, so isolation probes fail.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

type Turn = {
  /** Paths relative to the workspace; null deletes the file. */
  edits?: Record<string, string | null>;
  /** The structured handoff returned as the final message. */
  handoff?: unknown;
  /** Announce `ready-<name>` and wait for `go-<name>` before answering, for mid-run interventions. */
  pause?: string;
  /** Sleep before answering, for deadline trials. */
  sleepMs?: number;
};
type Config = {
  realCodex: string;
  mode: "passthrough" | "scripted" | "quota" | "unconfined-sandbox";
  session?: string;
  first?: Turn;
  resume?: Turn;
};

const [directory, ...args] = process.argv.slice(2);
if (!directory) process.exit(2);
const config = JSON.parse(readFileSync(join(directory, "shim.json"), "utf8")) as Config;
// Arguments only: the environment can hold sign-in material.
appendFileSync(join(directory, "calls.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), args: args.filter(arg => !arg.startsWith("permissions.")) })}\n`);

// The factory's permission profile lets the sandbox read the Codex executable it found on PATH:
// this shim's wrapper. Codex re-executes its own binary inside the sandbox, so name the real
// binary there instead, exactly as an unshimmed run would.
const wrapper = realpathSync(join(directory, "codex"));
const realBinary = realpathSync(config.realCodex);
const profile = (argv: string[]) => argv.map(arg => arg.startsWith("permissions.") ? arg.split(JSON.stringify(wrapper)).join(JSON.stringify(realBinary)) : arg);

function real(argv: string[], stdin: "inherit" | "pipe" = "inherit") {
  const child = Bun.spawn([realBinary, ...profile(argv)], { cwd: process.cwd(), env: process.env, stdin, stdout: stdin === "pipe" ? "pipe" : "inherit", stderr: "pipe" });
  // The factory keeps only a bounded tail of stderr in memory; keep the session's for diagnosis.
  const log = argv[0] === "exec" ? join(directory!, "codex-stderr.log") : null;
  void (async () => {
    for await (const chunk of child.stderr) {
      process.stderr.write(chunk);
      if (log) appendFileSync(log, chunk);
    }
  })();
  return child;
}

async function passthrough(): Promise<never> {
  const child = real(args);
  if (args[0] === "exec") writeFileSync(join(directory!, "real-codex.pid"), String(child.pid));
  process.exit(await child.exited);
}

const emit = (event: unknown) => writeSync(1, `${JSON.stringify(event)}\n`);

async function scripted(): Promise<never> {
  readFileSync(0, "utf8");
  const resume = args.includes("resume");
  const turn = (resume ? config.resume : config.first) ?? {};
  const session = config.session!;
  if (resume && args[args.indexOf("resume") + 1] !== session) process.exit(3);
  writeFileSync(join(directory!, "codex.pid"), String(process.pid));
  // Codex's session record, from which the factory reads the effective model and effort.
  const sessions = join(process.env.CODEX_HOME!, "sessions", "trials");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `rollout-scripted-${session}.jsonl`),
    `${JSON.stringify({ type: "session_meta", payload: { id: session } })}\n${JSON.stringify({ type: "turn_context", payload: { model: "scripted-agent", effort: "none" } })}\n`);
  emit({ type: "thread.started", thread_id: session });
  emit({ type: "turn.started" });
  for (const [path, content] of Object.entries(turn.edits ?? {})) {
    const target = join(process.cwd(), path);
    if (content === null) rmSync(target, { force: true });
    else { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content); }
  }
  if (turn.edits) emit({ type: "item.completed", item: { id: "item_1", type: "file_change", changes: Object.keys(turn.edits).map(path => ({ path, kind: "update" })), status: "completed" } });
  if (turn.pause) {
    writeFileSync(join(directory!, `ready-${turn.pause}`), new Date().toISOString());
    while (!existsSync(join(directory!, `go-${turn.pause}`))) Bun.sleepSync(250);
  }
  if (turn.sleepMs) Bun.sleepSync(turn.sleepMs);
  emit({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: JSON.stringify(turn.handoff) } });
  emit({ type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } });
  process.exit(0);
}

async function quota(): Promise<never> {
  const child = real(args, "pipe");
  writeFileSync(join(directory!, "real-codex.pid"), String(child.pid));
  const stdin = child.stdin as import("bun").FileSink;
  stdin.write(readFileSync(0));
  await stdin.end();
  const decoder = new TextDecoder();
  let buffer = "";
  let injected = false;
  for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      writeSync(1, `${line}\n`);
      if (!injected && line.includes('"turn.started"')) {
        injected = true;
        writeFileSync(join(directory!, "quota-injected"), new Date().toISOString());
        // The real Codex keeps running: the factory must stop it.
        emit({ type: "error", message: "You've hit your usage limit. Upgrade to Pro or try again later." });
      }
    }
  }
  process.exit(await child.exited);
}

async function unconfined(): Promise<never> {
  if (args[0] !== "sandbox") return passthrough();
  const command = args.slice(args.indexOf("--") + 1);
  const child = Bun.spawn(command, { cwd: process.cwd(), env: process.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(await child.exited);
}

if (args[0] !== "exec" && config.mode !== "unconfined-sandbox") await passthrough();
switch (config.mode) {
  case "passthrough": await passthrough(); break;
  case "scripted": await scripted(); break;
  case "quota": await quota(); break;
  case "unconfined-sandbox": await unconfined(); break;
}
