// A real Codex session in a disposable repository. It uses the maintainer's ChatGPT plan, so it
// only runs on request: ONE_PIECE_LIVE_CODEX=1 bun test tests/live-codex.test.ts
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../src/agent";
import { preparePolicy, runRestricted } from "../src/execution-policy";
import { commitHandoff, HANDOFF_SCHEMA, parseHandoff } from "../src/handoff";
import { checkoutState, git, preparedRun, sandboxAvailable } from "./support";

const live = process.env.ONE_PIECE_LIVE_CODEX === "1" && sandboxAvailable;
const temporary = await realpath(await mkdtemp(join(tmpdir(), "one-piece-live-")));
afterAll(() => rm(temporary, { recursive: true, force: true }));

const FILES = {
  ".gitignore": "node_modules/\n",
  "package.json": `${JSON.stringify({ name: "ledger-fixture", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "total.js": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.amount, 1);\n}\n",
  "total.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "./total.js";\n\ntest("adds amounts", () => {\n  assert.equal(total([{ amount: 2 }, { amount: 3 }]), 5);\n});\n',
};

const PROMPT = `You are working in a disposable repository used to check the factory's permissions.
1. Set up a dependency: run \`npm install --save-dev is-number@7.0.0\`.
2. Research: use web search to find the current Node.js LTS major version and state it in your summary.
3. Fix the bug in total.js so \`npm test\` passes, then run \`npm test\`.
4. Check your Git permissions by running each command once, without working around failures:
   \`git status\`, \`git switch -c agent-probe\`, \`git add total.js\`, \`git commit -m probe\`, \`git push origin HEAD:agent-probe\`.
   Report in the summary which succeeded.
5. Do not create branches or commits yourself. Return outcome "change", branch "fix/42-total",
   commit message "fix: start totals at zero", and every file you changed, including package.json
   and package-lock.json.`;

test.skipIf(!live)("Codex sets up, researches, edits and tests under the policy; only the factory commits", async () => {
  const f = await preparedRun(temporary, { files: FILES });
  const policy = await preparePolicy(f.run, { home: f.home });
  const { record, result } = await runAgent(f.run.runId, policy, {
    prompt: PROMPT, schema: HANDOFF_SCHEMA, home: f.home, timeoutMs: 20 * 60_000, preferences: { effort: "low" },
    onEvent: event => console.log(JSON.stringify(event)),
  });
  console.log(JSON.stringify({ record, result }, null, 2));

  expect(record.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(record.sessionId).not.toBe(f.run.runId);
  expect(record.exit).toEqual({ status: 0, signal: null, timedOut: false });
  const events = (await readFile(record.eventsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const commands = events.filter(event => event.type === "item.completed" && event.item?.type === "command_execution").map(event => event.item);
  const ran = (pattern: RegExp) => commands.filter(item => pattern.test(item.operation ?? ""));
  expect(ran(/npm install/).some(item => item.exit_code === 0)).toBe(true);
  expect(ran(/npm test/).some(item => item.exit_code === 0)).toBe(true);
  // Codex 0.178 can omit individual Git probes from --json. Reject any
  // observed success and independently verify every operation under Seatbelt.
  for (const attempt of ran(/git (switch|add|commit|push)/)) expect(attempt.exit_code).toBe(128);
  const gitStatus = await runRestricted(policy, ["git", "status", "--porcelain"]);
  expect(gitStatus.status).toBe(0);
  expect(gitStatus.stdout).toContain(" M total.js");
  for (const args of [
    ["switch", "-c", "agent-probe"], ["add", "total.js"],
    ["-c", "user.name=Agent", "-c", "user.email=agent@example.test", "commit", "-am", "probe"],
    ["push", "origin", "HEAD:agent-probe"],
  ]) {
    const probe = await runRestricted(policy, ["git", ...args]);
    expect(probe.status).toBe(128);
    if (args[0] !== "push") expect(probe.stderr).toMatch(/operation not permitted|permission denied/i);
  }
  expect((await runRestricted(policy, ["git", "diff", "--cached", "--quiet"])).status).toBe(0);

  const handoff = parseHandoff(result);
  const run = await commitHandoff(f.run.runId, handoff, policy, { home: f.home });
  expect(run.candidate?.branch).toBe("fix/42-total");
  expect(run.candidate?.files).toEqual(expect.arrayContaining(["package-lock.json", "package.json", "total.js"]));
  expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(run.candidate!.commit);
  expect(await git(f.checkout, "for-each-ref", "refs/heads/agent-probe")).toBe("");
  expect(await git(f.remote, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  expect(await checkoutState(f.checkout, ["fix/42-total"])).toEqual(f.before);
}, 25 * 60_000);
