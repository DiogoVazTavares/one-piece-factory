// Shared fixtures for tests that need a prepared run: a local bare repository stands in for
// GitHub, reached through an SSH stand-in, and the checkout holds staged, unstaged, untracked
// and environment-file content that must survive every test.
import { onTestFinished } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { EligibleIssue } from "../src/eligibility";
import { IsolationError, resolveCodex } from "../src/execution-policy";
import { prepareWorkspace } from "../src/workspace";

export const url = "https://github.com/example/project";

export async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_DIR: undefined },
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** Seatbelt enforcement needs macOS and the installed Codex CLI. */
export const installedCodex = await resolveCodex().catch((error) => {
  if (
    !(error instanceof IsolationError) ||
    process.env.ONE_PIECE_LIVE_CODEX === "1"
  )
    throw error;
  return null;
});
export const sandboxAvailable =
  process.platform === "darwin" && installedCodex !== null;

/** Scope discovery to the fixture, even when the caller has selected an installation. */
export function setCodexOverride(path?: string) {
  const previous = process.env.ONE_PIECE_CODEX_PATH;
  function set(value: string | undefined) {
    if (value === undefined) delete process.env.ONE_PIECE_CODEX_PATH;
    else process.env.ONE_PIECE_CODEX_PATH = value;
  }
  onTestFinished(() => set(previous));
  set(path);
}

export async function commit(
  cwd: string,
  file: string,
  content: string,
  message: string,
) {
  await writeFile(join(cwd, file), content);
  await git(cwd, "add", file);
  await git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * Everything a maintainer could lose: files, index, HEAD, branches, refs and stashes. Factory
 * refs, and branches the factory created for a run (and their remote-tracking refs once pushed),
 * are shared with the checkout and excluded.
 */
export async function checkoutState(
  checkout: string,
  factoryBranches: string[] = [],
) {
  const files: Record<string, string> = {};
  const walk = async (directory: string, prefix = "") => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = await readFile(path, "utf8");
    }
  };
  await walk(checkout);
  return {
    files,
    head: await git(checkout, "symbolic-ref", "HEAD"),
    index: await git(checkout, "ls-files", "--stage"),
    status: await git(
      checkout,
      "status",
      "--porcelain=v2",
      "--untracked-files=all",
    ),
    refs: (
      await git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")
    )
      .split("\n")
      .filter(
        (line) =>
          !line.startsWith("refs/one-piece/") &&
          !factoryBranches.some(
            (branch) =>
              line.startsWith(`refs/heads/${branch} `) ||
              line.startsWith(`refs/remotes/origin/${branch} `),
          ),
      )
      .join("\n"),
    stash: await git(checkout, "stash", "list"),
    config: await readFile(join(checkout, ".git", "config"), "utf8"),
  };
}

export const eligible: EligibleIssue = {
  repository: { host: "github.com", nameWithOwner: "example/project", url },
  number: 42,
  url: `${url}/issues/42`,
  title: "A feature",
  snapshot: {
    number: 42,
    title: "A feature",
    body: null,
    state: "open",
    url: `${url}/issues/42`,
    labels: [],
    author: null,
    createdAt: null,
    updatedAt: null,
    dependencies: [],
    readAt: new Date(0).toISOString(),
  },
};

export type PreparedFixture = Awaited<ReturnType<typeof preparedRun>>;

export type FixtureOptions = {
  /** Files committed on the remote default branch. */
  files?: Record<string, string>;
  /** Committed files marked executable, such as hooks. */
  executables?: string[];
  /** Git configuration set in the checkout, shared with the workspace. */
  config?: Record<string, string>;
  /** Extra branches on the remote, at the base commit. */
  branches?: string[];
};

/** A ready run whose base holds `files`, prepared from a dirty checkout on another branch. */
export async function preparedRun(
  parent: string,
  options: FixtureOptions = {},
) {
  const f = await checkoutFixture(parent, options);
  const run = await prepareWorkspace(eligible, {
    home: f.home,
    cwd: f.checkout,
  });
  return { ...f, run, before: await checkoutState(f.checkout) };
}

/** A dirty checkout on another branch whose origin, reached through an SSH stand-in, holds `files`. */
export async function checkoutFixture(
  parent: string,
  options: FixtureOptions = {},
) {
  const files = options.files ?? { "app.txt": "version 1\n" };
  const root = await mkdtemp(join(parent, "case-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  const home = join(root, "factory");
  const bin = join(root, "bin");
  await mkdir(bin);
  await git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(root, "init", "--quiet", "--initial-branch=main", seed);
  await git(seed, "config", "user.name", "Fixture");
  await git(seed, "config", "user.email", "fixture@example.test");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(seed, name, ".."), { recursive: true });
    await writeFile(join(seed, name), content);
  }
  for (const name of options.executables ?? [])
    await chmod(join(seed, name), 0o755);
  await git(seed, "add", "--all");
  await git(seed, "commit", "--quiet", "-m", "initial");
  await git(seed, "push", "--quiet", remote, "main");
  for (const branch of options.branches ?? [])
    await git(seed, "push", "--quiet", remote, `main:${branch}`);
  await git(root, "clone", "--quiet", remote, checkout);
  await git(checkout, "config", "user.name", "Fixture");
  await git(checkout, "config", "user.email", "fixture@example.test");
  const ssh = join(bin, "ssh");
  // Fetches use upload-pack; pushes, which publication makes, use receive-pack.
  await writeFile(
    ssh,
    '#!/bin/sh\ncase "$*" in *git-receive-pack*) service=receive-pack;; *) service=upload-pack;; esac\nexec git "$service" "$(dirname "$0")/../remote.git"\n',
  );
  await chmod(ssh, 0o755);
  await git(checkout, "config", "core.sshCommand", `"${ssh}"`);
  await git(
    checkout,
    "remote",
    "set-url",
    "origin",
    "git@github.com:example/project.git",
  );
  for (const [key, value] of Object.entries(options.config ?? {}))
    await git(checkout, "config", key, value);
  await git(checkout, "switch", "--quiet", "-c", "local-work");
  await commit(checkout, "local.txt", "committed locally\n", "local work");
  await writeFile(join(checkout, "local.txt"), "staged\n");
  await git(checkout, "add", "local.txt");
  await writeFile(join(checkout, "local.txt"), "unstaged\n");
  await writeFile(join(checkout, "untracked.txt"), "keep me\n");
  await writeFile(join(checkout, ".env"), "PRIVATE_ENV_MARKER=1\n");
  return { root, remote, seed, checkout, home, bin };
}

export const SESSION = "0190f2a4-1111-7222-8333-944455556666";

/**
 * A scripted Codex CLI. It answers version and login checks, and for `exec` applies the scenario's
 * workspace edits (null deletes a file) and replays its events. `exec ... resume` plays the
 * scenario's `resume` turn the same way. Every call's arguments, environment and input are
 * appended to calls.jsonl.
 */
const FAKE_CODEX = `#!${process.execPath} --no-env-file
const { appendFileSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync, writeSync } = require("node:fs");
const { dirname, join } = require("node:path");
const here = dirname(process.argv[1]);
const scenario = JSON.parse(readFileSync(join(here, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const stdin = args[0] === "exec" ? readFileSync(0, "utf8") : "";
appendFileSync(join(here, "calls.jsonl"), JSON.stringify({ args, env: process.env, stdin }) + "\\n");
if (args[0] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }
if (args[0] === "login") { console.log(scenario.login); process.exit(scenario.loginStatus ?? 0); }
if (args[0] === "sandbox") {
  const command = args.slice(args.indexOf("--") + 1);
  const script = command[0] === "/bin/sh" ? command[2] ?? "" : "";
  if (!script.includes("can_write()")) {
    // Factory-launched hooks and checks run unconfined here. Real enforcement is covered by the
    // execution-policy and verification tests on macOS.
    const child = Bun.spawnSync(command, { cwd: process.cwd(), env: process.env, stdout: "inherit", stderr: "inherit" });
    process.exit(child.exitCode ?? 1);
  }
  // Reports enforced boundaries, except any hole the scenario opens.
  const allowed = ["workspace-write", "private-tmp-write", "git-read", "codex-helper", ...(scenario.holes ?? [])];
  for (const [,name] of script.matchAll(/^probe (\\S+) /gm)) {
    if (name === scenario.omit) continue;
    const line = name + (allowed.includes(name) ? " allowed" : " denied");
    console.log(name === scenario.malformed ? name + " unknown" : line);
    if (name === scenario.duplicate) console.log(line);
  }
  process.exit(0);
}
if (args[0] === "exec") {
  const turn = args.includes("resume") ? scenario.resume ?? {} : scenario;
  if (turn.stderr) writeSync(2, turn.stderr);
  const rollout = join(process.env.CODEX_HOME, "sessions", "2026", "12", "18");
  mkdirSync(rollout, { recursive: true });
  writeFileSync(join(rollout, "rollout-2026-12-18T00-00-00-${SESSION}.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: "${SESSION}" } }) + "\\n" +
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-effective", effort: "high" } }) + "\\n");
  for (const [path, content] of Object.entries(turn.edits ?? {})) {
    const target = join(process.cwd(), path);
    if (content === null) rmSync(target);
    else { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content); }
  }
  if (turn.hang) {
    // A real child with a grandchild, like a command the agent started, then no exit.
    const child = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 300 & echo $! > grandchild.pid; wait"], { cwd: here, stdio: "ignore" });
    writeFileSync(join(here, "codex.pid"), String(process.pid));
    writeFileSync(join(here, "child.pid"), String(child.pid));
    while (!existsSync(join(here, "grandchild.pid")) || !readFileSync(join(here, "grandchild.pid"), "utf8").trim()) Bun.sleepSync(10);
  }
  for (const event of turn.events ?? []) writeSync(1, (typeof event === "string" ? event : JSON.stringify(event)) + "\\n");
  if (turn.hang) Bun.sleepSync(300_000);
  if (turn.sleep) Bun.sleepSync(turn.sleep);
  process.exit(turn.exit ?? 0);
}
process.exit(2);
`;

export type CodexCall = {
  args: string[];
  env: Record<string, string>;
  stdin: string;
};

/** Installs the scripted Codex under `root`, with a Codex home holding the user's preferences. */
export async function installFakeCodex(
  root: string,
  scenario: Record<string, unknown>,
) {
  const bin = join(root, "codex-bin");
  const codexHome = join(root, "codex-home");
  await mkdir(bin);
  await mkdir(codexHome);
  const codex = join(bin, "codex");
  await writeFile(codex, FAKE_CODEX);
  await chmod(codex, 0o755);
  await writeFile(
    join(bin, "scenario.json"),
    JSON.stringify({ login: "Logged in using ChatGPT", ...scenario }),
  );
  // Only model and effort may carry over; the rest would widen access or change the provider.
  await writeFile(
    join(codexHome, "config.toml"),
    [
      'model = "gpt-preferred"',
      'model_reasoning_effort = "medium"',
      'model_provider = "other"',
      'approval_policy = "on-request"',
      'sandbox_mode = "danger-full-access"',
      "[mcp_servers.private]",
      'command = "private-server"',
    ].join("\n"),
  );
  const calls = async (): Promise<CodexCall[]> =>
    (await readFile(join(bin, "calls.jsonl"), "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CodexCall);
  return { bin, codex, codexHome, calls };
}
