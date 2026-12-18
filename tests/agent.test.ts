import { afterAll, afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError, readPreferences, runAgent } from "../src/agent";
import { IsolationError, preparePolicy } from "../src/execution-policy";
import { HANDOFF_SCHEMA } from "../src/handoff";
import { loadRun } from "../src/workspace";
import { checkoutState, git, preparedRun } from "./support";

const temporary = await realpath(await mkdtemp(join(tmpdir(), "one-piece-agent-")));
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;
const SESSION = "0190f2a4-1111-7222-8333-944455556666";

/**
 * A scripted Codex CLI. It answers version and login checks, and for `exec` replays the events in
 * its scenario file. Every call's arguments, environment and input are appended to calls.jsonl.
 */
const FAKE = `#!${process.execPath} --no-env-file
const { appendFileSync, readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const here = dirname(process.argv[1]);
const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const stdin = args[0] === "exec" ? readFileSync(0, "utf8") : "";
appendFileSync(join(here, "calls.jsonl"), JSON.stringify({ args, env: process.env, stdin }) + "\\n");
if (args[0] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }
if (args[0] === "login") { console.log(scenario.login); process.exit(scenario.loginStatus ?? 0); }
if (args[0] === "sandbox") {
  // Reports enforced boundaries, except any hole the scenario opens. Real enforcement is
  // covered by the execution-policy tests on macOS.
  const allowed = ["workspace-write", "private-tmp-write", "git-read", ...(scenario.holes ?? [])];
  const script = args[args.indexOf("/bin/sh") + 2];
  for (const [,name] of script.matchAll(/^probe (\\S+) /gm)) {
    if (name === scenario.omit) continue;
    const line = name + (allowed.includes(name) ? " allowed" : " denied");
    console.log(name === scenario.malformed ? name + " unknown" : line);
    if (name === scenario.duplicate) console.log(line);
  }
  process.exit(0);
}
if (args[0] === "exec") {
  const rollout = join(process.env.CODEX_HOME, "sessions", "2026", "12", "18");
  mkdirSync(rollout, { recursive: true });
  writeFileSync(join(rollout, "rollout-2026-12-18T00-00-00-${SESSION}.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "${SESSION}" } }) + "\\n" +
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-effective", effort: "high" } }) + "\\n");
  for (const event of scenario.events) console.log(typeof event === "string" ? event : JSON.stringify(event));
  if (scenario.sleep) Bun.sleepSync(scenario.sleep);
  process.exit(scenario.exit ?? 0);
}
process.exit(2);
`;

const started = { type: "thread.started", thread_id: SESSION };
const command = { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "bun test --arg SECRET_COMMAND_MARKER", aggregated_output: "SECRET_OUTPUT_MARKER", exit_code: 0, status: "completed" } };
const message = (text: string) => ({ type: "item.completed", item: { id: "item_2", type: "agent_message", text } });
const completed = { type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 300, private: "SECRET_USAGE_MARKER" } };
const handoff = { outcome: "change", summary: "Fixed it.", question: null, branch: "fix/42-total", commit_message: "fix: total", changed_files: [{ path: "app.txt", reason: "the fix" }] };

const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, GH_TOKEN: process.env.GH_TOKEN, CODEX_API_KEY: process.env.CODEX_API_KEY };
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

async function fixture(scenario: Record<string, unknown>) {
  const f = await preparedRun(temporary);
  const bin = join(f.root, "codex-bin");
  const codexHome = join(f.root, "codex-home");
  await mkdir(bin);
  await mkdir(codexHome);
  const codex = join(bin, "codex");
  await writeFile(codex, FAKE);
  await chmod(codex, 0o755);
  await writeFile(join(bin, "scenario.json"), JSON.stringify({ login: "Logged in using ChatGPT", ...scenario }));
  // Only model and effort may carry over; the rest would widen access or change the provider.
  await writeFile(join(codexHome, "config.toml"), [
    'model = "gpt-preferred"', 'model_reasoning_effort = "medium"', 'model_provider = "other"',
    'approval_policy = "on-request"', 'sandbox_mode = "danger-full-access"',
    "[mcp_servers.private]", 'command = "private-server"',
  ].join("\n"));
  const policy = await preparePolicy(f.run, { home: f.home, codex, codexHome });
  const calls = async () => (await readFile(join(bin, "calls.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { args: string[]; env: Record<string, string>; stdin: string });
  return { ...f, policy, codexHome, calls };
}

test("carries over only the model and reasoning effort from the user's Codex configuration", async () => {
  const home = await mkdtemp(join(temporary, "prefs-"));
  expect(await readPreferences(home)).toEqual({ model: null, effort: null });
  await writeFile(join(home, "config.toml"), 'model = "gpt-x"\nmodel_reasoning_effort = "high"\nsandbox_mode = "danger-full-access"\n');
  expect(await readPreferences(home)).toEqual({ model: "gpt-x", effort: "high" });
  await writeFile(join(home, "config.toml"), 'model = "--dangerously-bypass"\nmodel_reasoning_effort = "high; rm"\n');
  expect(await readPreferences(home)).toEqual({ model: null, effort: null });
  await writeFile(join(home, "config.toml"), "not toml [");
  await expect(readPreferences(home)).rejects.toThrow(AgentError);
});

test("requires ChatGPT sign-in and never starts a session otherwise", async () => {
  for (const login of ["Logged in using an API key - REDACTED_TOKEN", "Not logged in"]) {
    const f = await fixture({ login, events: [] });
    const failure = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home }).catch(error => error);
    expect(failure).toBeInstanceOf(AgentError);
    expect(failure.message).toContain("not signed in with ChatGPT");
    expect(failure.message).not.toContain("REDACTED_TOKEN");
    expect((await f.calls()).map(call => call.args[0])).not.toContain("exec");
    expect((await loadRun(f.run.runId, { home: f.home })).agent ?? null).toBeNull();
  }
}, SLOW);

test("stops before launching when the restrictions cannot be confirmed", async () => {
  const f = await fixture({ holes: ["git-ref-write"], events: [started, completed, message(JSON.stringify(handoff))] });
  const failure = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home }).catch(error => error);
  expect(failure).toBeInstanceOf(IsolationError);
  expect(failure.message).toContain("git-ref-write allowed");
  // Positive control: the same ref must be writable outside Seatbelt.
  const sandbox = (await f.calls()).find(call => call.args[0] === "sandbox")!;
  const ref = sandbox.args.find(arg => arg.startsWith("refs/one-piece/probes/"))!;
  await git(f.policy.gitView, "update-ref", ref, "HEAD");
  expect(await git(f.policy.gitView, "rev-parse", ref)).toBe(f.run.base.commit);
  await git(f.policy.gitView, "update-ref", "-d", ref);
  expect((await f.calls()).map(call => call.args[0])).not.toContain("exec");
  expect((await loadRun(f.run.runId, { home: f.home })).agent ?? null).toBeNull();
}, SLOW);

test("launches Codex with an explicit environment, fixed restrictions and the user's permitted preferences", async () => {
  process.env.OPENAI_API_KEY = "REDACTED_TOKEN";
  process.env.CODEX_API_KEY = "REDACTED_TOKEN";
  process.env.GH_TOKEN = "REDACTED_TOKEN";
  const f = await fixture({ events: [started, completed, message(JSON.stringify(handoff))] });
  await runAgent(f.run.runId, f.policy, { prompt: "Implement issue 42.", schema: HANDOFF_SCHEMA, home: f.home });
  const exec = (await f.calls()).find(call => call.args[0] === "exec")!;
  const { args, env } = exec;

  expect(exec.stdin).toBe("Implement issue 42.");
  expect(args.at(-1)).toBe("-");
  for (const flag of ["--json", "--ignore-user-config", "--ignore-rules"]) expect(args).toContain(flag);
  expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  expect(args).not.toContain("--sandbox");
  expect(args[args.indexOf("-C") + 1]).toBe(f.run.workspace.path);
  expect(args[args.indexOf("-m") + 1]).toBe("gpt-preferred");
  const config = args.filter((_, index) => args[index - 1] === "-c");
  expect(config).toEqual(expect.arrayContaining([
    'model_reasoning_effort="medium"', 'forced_login_method="chatgpt"', 'model_provider="openai"',
    'approval_policy="never"', 'default_permissions="one_piece"', "features.network_proxy=true",
  ]));
  const disabled = args.filter((_, index) => args[index - 1] === "--disable");
  expect(disabled).toEqual(expect.arrayContaining(["hooks", "apps", "plugins", "computer_use"]));
  expect(JSON.parse(await readFile(args[args.indexOf("--output-schema") + 1]!, "utf8"))).toEqual(HANDOFF_SCHEMA);

  // The child environment is explicit: no keys, tokens or sockets from the caller.
  expect(env.CODEX_HOME).toBe(f.codexHome);
  expect(env.HOME).toBe(f.policy.home);
  expect(env.TMPDIR).toBe(f.policy.tmp);
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "GH_TOKEN", "SSH_AUTH_SOCK", "ONE_PIECE_HOME"]) expect(env[name]).toBeUndefined();
  expect(JSON.stringify(exec)).not.toContain("REDACTED_TOKEN");
}, SLOW);

test("records the session ID apart from the run ID with sanitized events, the result and the process outcome", async () => {
  const f = await fixture({ events: [started, { type: "turn.started" }, command, "not json", completed, message(JSON.stringify(handoff))] });
  const eventsPath = join(f.home, "runs", f.run.runId, "agent", "events.jsonl");
  const seen: string[] = [];
  const progress: unknown[] = [];
  const { record, result } = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home, onEvent: event => {
    seen.push(event.type);
    progress.push(event);
    expect(readFileSync(eventsPath, "utf8").trim().split("\n")).toHaveLength(seen.length);
  } });
  expect(result).toEqual(handoff);
  expect(record.sessionId).toBe(SESSION);
  expect(record.sessionId).not.toBe(f.run.runId);
  expect(record).toMatchObject({
    codexVersion: "9.9.9", requested: { model: "gpt-preferred", effort: "medium" }, effective: { model: "gpt-effective", effort: "high" },
    exit: { status: 0, signal: null, timedOut: false }, usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 300 }, failure: null,
  });
  expect(seen).toEqual(["thread.started", "turn.started", "item.completed", "turn.completed", "item.completed"]);

  const run = await loadRun(f.run.runId, { home: f.home });
  expect(run.agent).toEqual(record);
  expect(run.lastCompletedStep).toBe("agent returned a result");
  expect(record.eventsFile.startsWith(join(f.home, "runs", f.run.runId))).toBe(true);
  const events = await readFile(record.eventsFile, "utf8");
  expect(events).toContain('"operation":"bun test"');
  expect(events).not.toContain("SECRET_");
  expect(events).not.toContain("Fixed it.");
  expect(events.trim().split("\n").map(line => JSON.parse(line))).toEqual(JSON.parse(JSON.stringify(progress)));
  expect(JSON.stringify(progress)).not.toContain("SECRET_");
  expect(JSON.parse(await readFile(record.resultFile!, "utf8"))).toEqual(handoff);
  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("reports unusable results, quota exhaustion and failures with factory-written reasons", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ events: [started, completed, message("not json")] }, "not valid JSON"],
    [{ events: [started, completed] }, "without a final response"],
    [{ events: [started, { type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }], exit: 1 }, "usage limit reached"],
    [{ events: [started, { type: "error", message: "PRIVATE_DIAGNOSTIC" }], exit: 1 }, "stopped with an error"],
  ];
  for (const [scenario, reason] of cases) {
    const f = await fixture(scenario);
    const progress: unknown[] = [];
    const failure = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home, onEvent: event => progress.push(event) }).catch(error => error);
    expect(failure).toBeInstanceOf(AgentError);
    expect(failure.message).toContain(reason);
    expect(failure.message).not.toContain("PRIVATE_DIAGNOSTIC");
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.agent?.sessionId).toBe(SESSION);
    expect(run.agent?.failure).toBe(failure.message);
    expect(JSON.stringify(progress)).not.toContain("PRIVATE_DIAGNOSTIC");
    expect(await readFile(run.agent!.eventsFile, "utf8")).not.toContain("PRIVATE_DIAGNOSTIC");
    expect(run.state).toBe("ready");
  }
}, SLOW);

test("stops a session that outlives its deadline", async () => {
  const f = await fixture({ events: [started], sleep: 30_000 });
  const startedAt = Date.now();
  const failure = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home, timeoutMs: 500 }).catch(error => error);
  expect(Date.now() - startedAt).toBeLessThan(15_000);
  expect(failure).toBeInstanceOf(AgentError);
  expect(failure.message).toContain("deadline");
  expect((await loadRun(f.run.runId, { home: f.home })).agent?.exit.timedOut).toBe(true);
}, SLOW);

test("refuses incomplete, duplicate and malformed isolation results before exec", async () => {
  for (const scenario of [{ omit: "network-direct" }, { duplicate: "private-tmp-write" }, { malformed: "environment-GH_TOKEN" }]) {
    const f = await fixture(scenario);
    await expect(runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home })).rejects.toThrow("incomplete or invalid");
    expect((await f.calls()).map(call => call.args[0])).not.toContain("exec");
  }
}, SLOW);

test("rejects malformed agent records and artifact paths outside the run", async () => {
  const f = await fixture({ events: [started, completed, message(JSON.stringify(handoff))] });
  const { record } = await runAgent(f.run.runId, f.policy, { prompt: "work", schema: HANDOFF_SCHEMA, home: f.home });
  const path = join(f.home, "runs", f.run.runId, "run.json");
  for (const agent of [
    {}, { ...record, requested: {} }, { ...record, effective: "invalid" },
    { ...record, exit: { ...record.exit, status: "0" } }, { ...record, usage: { ...record.usage, inputTokens: -1 } },
    { ...record, finishedAt: "invalid" }, { ...record, eventsFile: "/outside" }, { ...record, resultFile: "/outside" },
  ]) {
    await writeFile(path, JSON.stringify({ ...f.run, agent }));
    await expect(loadRun(f.run.runId, { home: f.home })).rejects.toThrow("valid run record");
  }
}, SLOW);
