// Shared fixtures for tests that need a prepared run, a scripted Codex or a scripted GitHub CLI.
// They work under Bun and Node, and the scripts run on whichever runtime runs the test.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IsolationError, resolveCodex } from "../src/execution-policy.ts";
import { prepareWorkspace } from "../src/workspace.ts";
import {
  checkoutFixture,
  checkoutState,
  eligible,
  url,
  type FixtureOptions,
} from "./checkout.ts";
export {
  checkoutFixture,
  checkoutState,
  commit,
  eligible,
  git,
  url,
  type FixtureOptions,
} from "./checkout.ts";

/** Arguments that keep the runtime from loading a checkout's `.env`. Node never does. */
export const RUNTIME_FLAGS = process.versions.bun ? ["--no-env-file"] : [];
const SCRIPT_RUNTIME = [process.execPath, ...RUNTIME_FLAGS].join(" ");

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

export type PreparedFixture = Awaited<ReturnType<typeof preparedRun>>;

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

export const SESSION = "0190f2a4-1111-7222-8333-944455556666";

/**
 * Files under `sessions` that are not SESSION's record. They surround its directory, so a lookup
 * that accepts one finds it first whichever way it walks the dates.
 */
export const UNRELATED_RECORDS = ["17", "19"].flatMap((day) => [
  `2026/12/${day}/rollout-2026-12-${day}T00-00-00-0190f2a4-9999-7222-8333-944455556666.jsonl`,
  `2026/12/${day}/rollout-${SESSION}.jsonl`,
  `2026/12/${day}/rollout-2026-12-${day}T00-00-00-${SESSION}.jsonl.bak`,
  `2026/12/${day}/other-2026-12-${day}T00-00-00-${SESSION}.jsonl`,
  `2026/12/${day}/.hidden/rollout-2026-12-${day}T00-00-00-${SESSION}.jsonl`,
]);

/**
 * A scripted Codex CLI. It answers version and login checks, and for `exec` applies the scenario's
 * workspace edits (null deletes a file) and replays its events. `exec ... resume` plays the
 * scenario's `resume` turn the same way. Every call's arguments, environment and input are
 * appended to calls.jsonl.
 */
const FAKE_CODEX = `#!${SCRIPT_RUNTIME}
const { appendFileSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync, writeSync } = require("node:fs");
const { dirname, join } = require("node:path");
const here = dirname(process.argv[1]);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
    const child = require("node:child_process").spawnSync(command[0], command.slice(1), { stdio: ["ignore", "inherit", "inherit"] });
    process.exit(child.status ?? 1);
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
  const record = (path, model, effort) => {
    const target = join(process.env.CODEX_HOME, "sessions", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, [{ type: "session_meta", payload: {} }, { type: "turn_context", payload: { model, effort } }]
      .map((entry) => JSON.stringify(entry) + "\\n").join(""));
  };
  record("2026/12/18/rollout-2026-12-18T00-00-00-${SESSION}.jsonl", "gpt-effective", "high");
  for (const path of ${JSON.stringify(UNRELATED_RECORDS)}) record(path, "gpt-unrelated", "low");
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
    while (!existsSync(join(here, "grandchild.pid")) || !readFileSync(join(here, "grandchild.pid"), "utf8").trim()) sleep(10);
  }
  for (const event of turn.events ?? []) writeSync(1, (typeof event === "string" ? event : JSON.stringify(event)) + "\\n");
  if (turn.hang) sleep(300_000);
  if (turn.sleep) sleep(turn.sleep);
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

/**
 * A GitHub CLI stand-in for an eligible issue with a resolved dependency. `lose` creates the
 * first draft but fails before answering. `reject` refuses the first request. Every call is
 * appended to calls.jsonl with its start time.
 */
export async function fakeGitHub(
  directory: string,
  options: { hang?: boolean; firstDraft?: "lose" | "reject" } = {},
) {
  await mkdir(directory);
  const gh = join(directory, "gh");
  await writeFile(
    gh,
    `#!${SCRIPT_RUNTIME}
const args = process.argv.slice(2);
if (${options.hang === true}) {
  // Never answers, with a child and grandchild of its own.
  const { existsSync, readFileSync, writeFileSync } = require("node:fs");
  const here = ${JSON.stringify(directory)};
  const child = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 300 & echo $! > grandchild.pid; wait"], { cwd: here, stdio: "ignore" });
  writeFileSync(here + "/child.pid", String(child.pid));
  writeFileSync(here + "/gh.pid", String(process.pid));
  setInterval(() => {}, 1000);
} else {
const connection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
// Pull requests persist between calls, with heads read from the bare remote beside this directory.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const here = ${JSON.stringify(directory)};
appendFileSync(here + "/calls.jsonl", JSON.stringify({ args, at: Date.now() }) + "\\n");
const firstDraft = ${JSON.stringify(options.firstDraft ?? null)};
const store = here + "/pulls.json";
const pulls = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : [];
const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
let reply;
if (args.includes('--input')) {
  const earlier = existsSync(here + "/drafts.log");
  appendFileSync(here + "/drafts.log", "request\\n");
  if (firstDraft === "reject" && !earlier) {
    console.error("gh: Validation Failed (HTTP 422)");
    process.exit(1);
  }
  const request = JSON.parse(readFileSync(args[args.indexOf('--input') + 1], "utf8"));
  const sha = require("node:child_process").spawnSync("git", ["--git-dir", here + "/../remote.git", "rev-parse", "refs/heads/" + request.head]).stdout.toString().trim();
  const number = pulls.length + 1;
  reply = { number, html_url: ${JSON.stringify(url)} + "/pull/" + number, state: "open", draft: request.draft, merged_at: null,
    title: request.title, body: request.body, head: { ref: request.head, sha, repo: { full_name: "example/project" } }, base: { ref: request.base } };
  pulls.push(reply);
  writeFileSync(store, JSON.stringify(pulls));
  if (firstDraft === "lose" && !earlier) {
    console.error("gh: PRIVATE_DIAGNOSTIC unexpected EOF");
    process.exit(1);
  }
}
else if (endpoint.includes('/pulls?')) reply = [pulls];
else if (/[/]pulls[/][0-9]+$/.test(endpoint)) reply = pulls[Number(endpoint.split('/').pop()) - 1];
else if (args.includes('graphql') && args.some(a => a.includes('closingIssuesReferences'))) reply = { data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 42, repository: { nameWithOwner: 'example/project' } }] } } } } };
else if (endpoint.endsWith('/check-runs?per_page=100')) reply = [{ total_count: 1, check_runs: [{ status: 'queued', conclusion: null }] }];
else if (endpoint.endsWith('/status?per_page=100')) reply = [{ total_count: 0, statuses: [] }];
else if (args[0] === 'repo') reply = { nameWithOwner: 'example/project', url: ${JSON.stringify(url)} };
else if (args.includes('graphql')) reply = { data: { repository: { issue: args.some(a => a.includes('timelineItems(')) ? { timelineItems: connection } : { closedByPullRequestsReferences: connection } } } };
else if (args.some(a => a.includes('/dependencies/'))) reply = [[{ number: 41, title: 'Choose initial value', body: 'Settle this before implementing.', html_url: ${JSON.stringify(`${url}/issues/41`)}, state: 'closed' }]];
else if (args.some(a => a.includes('/issues/41/comments'))) reply = [[{ user: { login: 'maintainer' }, body: 'Use zero as the initial value.' }]];
else if (args.some(a => a.includes('/comments'))) reply = [[{ user: { login: 'maintainer' }, created_at: '2026-12-18T00:00:00Z', body: 'Totals must start at zero.' }]];
else reply = { number: 42, title: 'Totals are off by one', body: 'The total of 2 and 3 is 6.', html_url: ${JSON.stringify(`${url}/issues/42`)}, state: 'open', labels: [], user: { login: 'maintainer' }, issue_dependencies_summary: { total_blocked_by: 1 } };
console.log(JSON.stringify(reply));
}
`,
  );
  await chmod(gh, 0o755);
}
