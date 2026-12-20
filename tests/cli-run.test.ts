import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadRun } from "../src/workspace";
import {
  checkoutFixture,
  checkoutState,
  git,
  installFakeCodex,
  SESSION,
  url,
} from "./support";
import {
  FILES,
  FIXED,
  EDITS,
  change,
  question,
  started,
  inspected,
  message,
  completed,
  work,
  firstTurn,
  correction,
  resumed,
} from "./implementation-fixtures";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-cli-run-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

const cli = resolve(import.meta.dir, "../src/cli.ts");

/** A stateless GitHub CLI stand-in for an eligible issue with a resolved dependency. */
async function fakeGitHub(directory: string, options: { hang?: boolean } = {}) {
  await mkdir(directory);
  const gh = join(directory, "gh");
  await writeFile(
    gh,
    `#!${process.execPath} --no-env-file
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
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const here = ${JSON.stringify(directory)};
const store = here + "/pulls.json";
const pulls = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : [];
const endpoint = args.find(a => a.startsWith('repos/')) ?? '';
let reply;
if (args.includes('--input')) {
  const request = JSON.parse(readFileSync(args[args.indexOf('--input') + 1], "utf8"));
  const sha = Bun.spawnSync(["git", "--git-dir", here + "/../remote.git", "rev-parse", "refs/heads/" + request.head]).stdout.toString().trim();
  const number = pulls.length + 1;
  reply = { number, html_url: ${JSON.stringify(url)} + "/pull/" + number, state: "open", draft: request.draft, merged_at: null,
    title: request.title, body: request.body, head: { ref: request.head, sha, repo: { full_name: "example/project" } }, base: { ref: request.base } };
  pulls.push(reply);
  writeFileSync(store, JSON.stringify(pulls));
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

async function submit(scenario: Record<string, unknown>, args: string[] = []) {
  const f = await checkoutFixture(temporary, { files: FILES });
  const fake = await installFakeCodex(f.root, scenario);
  await fakeGitHub(join(f.root, "gh-bin"));
  const before = await checkoutState(f.checkout);
  async function invoke(args: string[]) {
    const script = `import { main } from ${JSON.stringify(cli)};\nprocess.exitCode = await main(${JSON.stringify(["run", "42", ...args])}, { codex: ${JSON.stringify(fake.codex)} });`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      cwd: f.checkout,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `${fake.bin}:${join(f.root, "gh-bin")}:${process.env.PATH}`,
        ONE_PIECE_HOME: f.home,
        CODEX_HOME: fake.codexHome,
      },
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { status, stdout, stderr };
  }
  return {
    ...f,
    before,
    calls: fake.calls,
    codexHome: fake.codexHome,
    invoke,
    ...(await invoke(args)),
  };
}

// A live agent can return a question, even with claimed evidence, without running anything (#38).
test(
  "a question asked without any observed command is not treated as a product decision",
  async () => {
    const result = await submit({
      events: [started, completed, message(question)],
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("Question for the maintainer:");
    expect(result.stderr).toContain(
      "stopped while validating the agent's result: The agent returned a question without running any command, so it is not treated as a product decision.",
    );
    expect(result.stderr).toContain(
      'It asked: "Should totals round half up or half to even?"',
    );
    expect(result.stderr).toContain(
      "Resubmit with --restart for a fresh attempt.",
    );
    const [runId] = /Run (\S+) stopped/.exec(result.stderr)!.slice(1);
    const run = await loadRun(runId!, { home: result.home });
    expect(run).toMatchObject({
      state: "failed",
      failure: { step: "validating the agent's result" },
    });
    expect(run.agent?.commands).toBe(0);
    expect(await checkoutState(result.checkout)).toEqual(result.before);
  },
  SLOW,
);

test(
  "CLI overrides only the specified preference on each fresh run",
  async () => {
    const f = await submit(
      { events: [started, inspected, completed, message(question)] },
      ["--model", "run-model"],
    );
    expect(f.status).toBe(1);
    const runs = join(f.home, "runs");
    const firstId = readdirSync(runs)[0]!;
    const first = await loadRun(firstId, { home: f.home });
    expect(first.state).toBe("needs-clarification");
    expect(first.agent).toMatchObject({
      requested: { model: "run-model", effort: "medium" },
      effective: { model: "gpt-effective", effort: "high" },
    });

    const config = await readFile(join(f.codexHome, "config.toml"), "utf8");
    const restarted = await f.invoke(["--restart", "--effort=low"]);
    expect(restarted.status).toBe(1);
    const secondId = readdirSync(runs).find((id) => id !== firstId)!;
    const second = await loadRun(secondId, { home: f.home });
    expect(second.restartOf).toBe(firstId);
    expect(second.agent?.requested).toEqual({
      model: "gpt-preferred",
      effort: "low",
    });
    const execs = (await f.calls()).filter((call) => call.args[0] === "exec");
    expect(execs).toHaveLength(2);
    for (const [index, run] of [first, second].entries()) {
      const args = execs[index]!.args;
      expect(args[args.indexOf("-m") + 1] ?? null).toBe(
        run.agent!.requested.model,
      );
      expect(args).toContain(
        `model_reasoning_effort="${run.agent!.requested.effort}"`,
      );
    }
    expect(await loadRun(firstId, { home: f.home })).toEqual(first);
    expect(await readFile(join(f.codexHome, "config.toml"), "utf8")).toBe(
      config,
    );
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "one-piece run points to private, bounded diagnostics when Codex exits before starting a session",
  async () => {
    const result = await submit(
      {
        exit: 1,
        stderr: [
          "Authorization: Bearer " + "PRIVATE_".repeat(3000),
          "OPENAI_API_KEY=PRIVATE_KEY",
          '  "access_token": "PRIVATE_TOKEN",',
          "Cookie: session=PRIVATE_COOKIE",
          "https://user:PRIVATE_PASSWORD@example.org/?key=PRIVATE_QUERY",
          "sk-proj-PRIVATE_CREDENTIAL",
          "-----BEGIN PRIVATE KEY-----",
          "PRIVATE_MATERIAL",
          "-----END PRIVATE KEY-----",
          "\x1b[31mError: Failed to initialize network proxy\x1b[0m",
          "Caused by: Address already in use (os error 48)",
        ].join("\n"),
      },
      ["--verbose"],
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Codex stopped with an error");
    const id = readdirSync(join(result.home, "runs"))[0]!;
    const run = await loadRun(id, { home: result.home });
    const path = join(result.home, "runs", id, "agent", "diagnostics.log");
    expect(result.stderr).toContain(`Diagnostics: ${path}\n`);
    expect(run.agent).toMatchObject({
      sessionId: null,
      diagnosticsFile: path,
      exit: { status: 1 },
    });
    const log = await readFile(path, "utf8");
    expect(log).toContain("Failed to initialize network proxy");
    expect(log).toContain("Address already in use (os error 48)");
    expect(log).not.toContain("\x1b");
    expect(log).not.toContain("PRIVATE_");
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(16_384);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const visible = result.stdout + result.stderr + JSON.stringify(run);
    expect(visible).not.toContain("PRIVATE_");
    expect(visible).not.toContain("Failed to initialize network proxy");
    expect(await readFile(run.agent!.eventsFile, "utf8")).toBe("");
  },
  SLOW,
);

test(
  "one-piece run publishes the verified candidate as one draft, with the agent's evidence kept apart",
  async () => {
    const result = await submit({
      edits: EDITS,
      events: [...work, completed, message(change)],
    });
    expect(result.status).toBe(0);
    const commit =
      /^Candidate: ([0-9a-f]{40}) on branch fix\/42-zero-total \(committed locally by the factory\)$/m.exec(
        result.stdout,
      )?.[1];
    expect(commit).toBeDefined();
    const brief = (await result.calls()).find(
      (call) => call.args[0] === "exec",
    )!.stdin;
    expect(brief).toContain("Choose initial value");
    expect(brief).toContain("Use zero as the initial value.");
    for (const text of [
      "Files (2): tests/zero.sh, total.sh",
      "Change type: bug fix",
      "  - [repository] sh check.sh\n    full test suite",
      "Regression test: tests/zero.sh",
      "Shows the defect: Expected 5, received 6",
      "Expected failure on the base:\n    Expected 5, received 6",
      `Independent verification (run by the factory) of ${commit} against base `,
      "    Original code with the test changes: reproduced (exit 1)",
      "    Candidate: passed (exit 0)",
      "  Passed [repository] sh check.sh: exit 0",
      "  Result: verified. Only this exact commit is eligible for publication.",
      "risks above",
      "Agent's report (its own account, separate from the factory's verification):",
      "  Evidence (as the agent reports it):",
      "  Commands the factory observed during this attempt: 1",
      "  - Callers relying on the old offset change behavior.",
      "Suggested pull request: fix: start totals at zero",
    ]) {
      expect(result.stdout).toContain(text);
    }
    // Captured output gets plain progress lines without terminal control sequences.
    expect(result.stderr).toMatch(/^\[00:0\d\] Checking issue eligibility$/m);
    expect(result.stderr).toContain("] Codex session started\n");
    expect(result.stderr).toContain("] bun test exited with status 1\n");
    expect(result.stderr).not.toContain("\r");
    expect(result.stderr).not.toContain("\x1b");
    expect(result.stderr).not.toContain("PRIVATE_");
    expect(result.stderr).toContain(
      "] Pushing the verified commit to fix/42-zero-total\n",
    );
    expect(result.stderr).toContain(
      `] Draft pull request ready: ${url}/pull/1\n`,
    );
    for (const text of [
      `Draft pull request: ${url}/pull/1\n`,
      `  Commit ${commit} on branch fix/42-zero-total\n`,
      "  Base: main at ",
      "  Local verification: verified by the factory: the regression test failed as expected on the original code and passed on the candidate; 1 of 1 check passed\n",
      "  Linked to the issue: yes\n",
      "  CI: pending (1 of 1 still running). The factory does not wait for CI.\n",
      "  Footer: names the factory and the run ID\n",
      "  Elapsed: ",
      "  Cleanup: removed ",
      "The factory never merges.",
    ])
      expect(result.stdout).toContain(text);
    // Exactly one draft, for the exact verified commit, which is what the remote branch holds.
    const pulls = JSON.parse(
      await readFile(join(result.root, "gh-bin", "pulls.json"), "utf8"),
    );
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toMatchObject({
      draft: true,
      title: "fix: start totals at zero",
      head: { ref: "fix/42-zero-total", sha: commit },
      base: { ref: "main" },
    });
    expect(pulls[0].body).toContain("Closes #42");
    expect(pulls[0].body).toContain("<sub>Opened by One Piece Factory");
    expect(
      await git(result.remote, "rev-parse", "refs/heads/fix/42-zero-total"),
    ).toBe(commit!);
    expect(await checkoutState(result.checkout, ["fix/42-zero-total"])).toEqual(
      result.before,
    );
  },
  SLOW,
);

test(
  "one-piece run --no-attribution publishes a draft without the factory footer",
  async () => {
    const result = await submit(
      { edits: EDITS, events: [started, completed, message(change)] },
      ["--no-attribution"],
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("  Footer: omitted\n");
    const [pull] = JSON.parse(
      await readFile(join(result.root, "gh-bin", "pulls.json"), "utf8"),
    );
    expect(pull.body).not.toContain("One Piece Factory");
    expect(pull.body).toContain("## Independent verification");
  },
  SLOW,
);

test(
  "one-piece run stops on a malformed result and reports the step, reason and preserved workspace",
  async () => {
    const result = await submit({
      edits: EDITS,
      events: [started, completed, message({ ...change, pull_request: null })],
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("Candidate:");
    expect(result.stderr).toMatch(
      /Run \S+ stopped while validating the agent's result: The agent proposed a change without pull request content\. Last completed step: agent returned a result\. Workspace preserved: \S+\. Record: \S+run\.json\./,
    );
    expect(await checkoutState(result.checkout)).toEqual(result.before);
  },
  SLOW,
);

test(
  "one-piece run --verbose reports the agent's question with sanitized event detail",
  async () => {
    const result = await submit(
      { events: [...work, completed, message(question)] },
      ["--verbose"],
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Question for the maintainer: Should totals round half up or half to even?\n",
    );
    expect(result.stdout).toContain(
      "Evidence the agent reported (not observed by the factory):",
    );
    expect(result.stdout).toContain(
      "Commands the factory observed during the session: 1",
    );
    expect(result.stdout).toContain("rg rounding");
    expect(result.stdout).toContain("No rounding rule is documented.");
    expect(result.stdout).toContain("Rounding could affect totals.");
    expect(result.stderr).toContain(
      "the agent needs a product decision before implementing. Nothing was committed.",
    );
    expect(result.stderr).toContain(
      '{"type":"item.completed","item":{"id":"item_2","type":"command_execution","status":"failed","operation":"bun test","exit_code":1}}',
    );
    expect(result.stderr).not.toContain("PRIVATE_");
    expect(await checkoutState(result.checkout)).toEqual(result.before);
  },
  SLOW,
);

test(
  "plain and verbose stderr escape untrusted branches and filenames, including failure diagnostics",
  async () => {
    const unsafe = "untrusted\x1b[0m\u009b";
    for (const args of [[], ["--verbose"]]) {
      const badBranch = { ...change, branch: "fix/42-" + unsafe };
      const badFile = {
        ...change,
        changed_files: [
          ...change.changed_files,
          { path: unsafe + "\nforged", reason: "missing" },
        ],
      };
      for (const proposal of [badBranch, badFile]) {
        const result = await submit(
          { edits: EDITS, events: [started, completed, message(proposal)] },
          args,
        );
        expect(result.stderr).toContain("stopped while committing");
        expect(result.stderr).toContain("untrusted\ufffd[0m\ufffd");
        expect(result.stderr).not.toMatch(/[\x1b\u009b\r]|\nforged/);
        expect(result.stdout).not.toContain("Candidate:");
      }
    }
  },
  SLOW,
);

test(
  "one-piece run reports the rejected first verification apart from the corrected candidate's",
  async () => {
    const result = await submit({
      ...firstTurn,
      resume: resumed({
        ...correction,
        pull_request: { ...change.pull_request, title: "fix: corrected total" },
      }),
    });
    expect(result.status).toBe(0);
    // The first attempt ran one command. The correction claimed evidence but ran none.
    expect(result.stdout).toContain("passes after removing the offset");
    expect(result.stdout).toContain(
      "  Commands the factory observed during this attempt: 0",
    );
    const commit =
      /^Candidate: ([0-9a-f]{40}) on branch fix\/42-zero-total/m.exec(
        result.stdout,
      )?.[1];
    expect(commit).toBeDefined();
    const first = result.stdout.indexOf(
      "First verification, before the correction (run by the factory) of ",
    );
    const second = result.stdout.indexOf(
      `Verification of the corrected candidate (run by the factory) of ${commit} against base `,
    );
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(result.stdout.slice(first, second)).toContain("  Result: rejected.");
    expect(result.stdout).toContain(
      `Correction: the rejection went back to Codex session ${SESSION}; the factory committed its edits as ${commit}`,
    );
    expect(result.stdout.slice(second)).toContain(
      "  Result: verified. Only this exact commit is eligible for publication.",
    );
    const [draft] = JSON.parse(
      await readFile(join(result.root, "gh-bin", "pulls.json"), "utf8"),
    );
    expect(draft).toMatchObject({
      title: "fix: corrected total",
      head: { sha: commit },
    });
    expect(await checkoutState(result.checkout, ["fix/42-zero-total"])).toEqual(
      result.before,
    );
  },
  SLOW,
);

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/** Waits for the stand-ins to record the process IDs of themselves and their descendants. */
async function processIDs(directory: string, names: string[]) {
  const read = (name: string) =>
    existsSync(join(directory, name))
      ? Number(
          require("node:fs").readFileSync(join(directory, name), "utf8").trim(),
        )
      : 0;
  await until(() => names.every((name) => read(name) > 0));
  return names.map(read);
}

/** Starts `one-piece run 42` with a controlled deadline, without waiting for it to finish. */
async function launch(
  scenario: Record<string, unknown>,
  options: { deadlineMs?: number; hangGitHub?: boolean } = {},
) {
  const f = await checkoutFixture(temporary, { files: FILES });
  const fake = await installFakeCodex(f.root, scenario);
  const ghBin = join(f.root, "gh-bin");
  await fakeGitHub(ghBin, { hang: options.hangGitHub === true });
  const before = await checkoutState(f.checkout);
  const script = `import { main } from ${JSON.stringify(cli)};\nprocess.exitCode = await main(["run", "42"], { codex: ${JSON.stringify(fake.codex)}, deadlineMs: ${options.deadlineMs ?? 3_600_000} });`;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: f.checkout,
    stdout: "pipe",
    stderr: "pipe",
    // An API key in the caller's environment must never become a fallback.
    env: {
      ...process.env,
      PATH: `${fake.bin}:${ghBin}:${process.env.PATH}`,
      ONE_PIECE_HOME: f.home,
      CODEX_HOME: fake.codexHome,
      OPENAI_API_KEY: "sk-PRIVATE_KEY",
    },
  });
  const output = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const finished = async () => {
    const [status, stdout, stderr] = await output;
    return { status, stdout, stderr };
  };
  return { ...f, ...fake, ghBin, child, before, finished };
}

const STOPPED =
  /Run (\S+) stopped while running Codex: (.+?) Last completed step: created worktree\. Workspace preserved: (\S+)\. Uncertain remote effects: none\. Record: (\S+run\.json)\./;

/** The stopped run kept its record, its workspace and the agent's edits, and nothing outside it changed. */
async function expectPreserved(
  r: Awaited<ReturnType<typeof launch>>,
  stderr: string,
  stoppedBy: string,
  reason: string,
) {
  const match = STOPPED.exec(stderr);
  expect(match?.[2]).toBe(reason);
  const run = await loadRun(match![1]!, { home: r.home });
  expect(run).toMatchObject({
    state: "failed",
    lastCompletedStep: "created worktree",
    failure: {
      step: "running Codex",
      reason,
      stoppedBy,
      uncertainRemoteEffects: [],
    },
  });
  expect(match![3]).toBe(run.workspace.path);
  expect(match![4]).toBe(join(r.home, "runs", run.runId, "run.json"));
  expect(run.agent).toMatchObject({
    sessionId: SESSION,
    failure: reason,
    exit: { signal: "SIGKILL" },
  });
  expect(await readFile(join(run.workspace.path, "total.js"), "utf8")).toBe(
    FIXED,
  );
  expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(
    run.base!.commit,
  );
  expect(await checkoutState(r.checkout)).toEqual(r.before);
}

test(
  "Ctrl+C stops Codex with its child and grandchild, records the stop and keeps the work",
  async () => {
    const r = await launch({
      hang: true,
      edits: { "total.js": FIXED },
      events: [started],
    });
    const pids = await processIDs(r.bin, [
      "codex.pid",
      "child.pid",
      "grandchild.pid",
    ]);
    const events = join(
      r.home,
      "runs",
      readdirSync(join(r.home, "runs"))[0]!,
      "agent/events.jsonl",
    );
    await until(
      () =>
        existsSync(events) && readFileSync(events, "utf8").includes(SESSION),
    );
    expect(pids.every(alive)).toBe(true);
    r.child.kill("SIGINT");
    const result = await r.finished();
    expect(result.status).toBe(130);
    expect(result.stderr).toContain(
      "] Interrupted: stopping every process the run started\n",
    );
    await until(() => !pids.some(alive));
    expect(result.stdout).not.toContain("Candidate:");
    await expectPreserved(
      r,
      result.stderr,
      "interrupted",
      "The run was interrupted.",
    );
  },
  SLOW,
);

test(
  "the run's deadline, counted from submission, stops a session that never finishes",
  async () => {
    const started = Date.now();
    const r = await launch(
      {
        hang: true,
        edits: { "total.js": FIXED },
        events: [{ type: "thread.started", thread_id: SESSION }],
      },
      { deadlineMs: 8_000 },
    );
    const pids = await processIDs(r.bin, [
      "codex.pid",
      "child.pid",
      "grandchild.pid",
    ]);
    const result = await r.finished();
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "] Deadline reached: stopping every process the run started\n",
    );
    await until(() => !pids.some(alive));
    await expectPreserved(
      r,
      result.stderr,
      "deadline",
      "The run's deadline passed.",
    );
  },
  SLOW,
);

test(
  "exhausted quota stops the session at once without retrying or falling back to an API key",
  async () => {
    const limit = {
      type: "error",
      message: "You've hit your usage limit. PRIVATE_DIAGNOSTIC",
    };
    const r = await launch({
      hang: true,
      edits: { "total.js": FIXED },
      events: [started, limit],
    });
    const pids = await processIDs(r.bin, [
      "codex.pid",
      "child.pid",
      "grandchild.pid",
    ]);
    const result = await r.finished();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "] Codex usage limit reached: stopping every process the run started\n",
    );
    expect(result.stderr).not.toContain("PRIVATE_");
    await until(() => !pids.some(alive));
    await expectPreserved(
      r,
      result.stderr,
      "quota",
      "Codex usage limit reached. No other provider or API key is used; try again after it resets. The workspace is preserved.",
    );
    const execs = (await r.calls()).filter((call) => call.args[0] === "exec");
    expect(execs).toHaveLength(1);
    expect(execs[0]!.args).toContain('forced_login_method="chatgpt"');
    expect(execs[0]!.args).toContain('model_provider="openai"');
    expect(
      JSON.stringify((await r.calls()).map((call) => call.env)),
    ).not.toContain("PRIVATE_KEY");
  },
  SLOW,
);

test(
  "Ctrl+C during the eligibility check stops GitHub CLI and its descendants before any work starts",
  async () => {
    const r = await launch({}, { hangGitHub: true });
    const pids = await processIDs(r.ghBin, [
      "gh.pid",
      "child.pid",
      "grandchild.pid",
    ]);
    r.child.kill("SIGINT");
    const result = await r.finished();
    expect(result.status).toBe(130);
    expect(result.stderr).toContain(
      "Stopped while checking issue eligibility: The run was interrupted. No work was started.",
    );
    await until(() => !pids.some(alive));
    expect(existsSync(join(r.home, "runs"))).toBe(false);
    expect(await r.calls()).toEqual([]);
    expect(await checkoutState(r.checkout)).toEqual(r.before);
  },
  SLOW,
);

for (const missing of [false, true]) {
  test(
    `an interruption before thread.started preserves recovery details (missing record: ${missing})`,
    async () => {
      const r = await launch({
        hang: true,
        edits: { "total.js": FIXED },
        events: [],
      });
      await processIDs(r.bin, ["codex.pid", "child.pid", "grandchild.pid"]);
      const id = readdirSync(join(r.home, "runs"))[0]!;
      const record = join(r.home, "runs", id, "run.json");
      const run = await loadRun(id, { home: r.home });
      if (missing) renameSync(record, record + ".bak");
      r.child.kill("SIGINT");
      const result = await r.finished();
      expect(result.status).toBe(130);
      expect(result.stderr).toContain(`Run ${id} stopped while running Codex`);
      expect(result.stderr).toContain(run.workspace.path);
      expect(result.stderr).toContain(record);
      expect(result.stderr).not.toContain("No work was started");
      if (missing)
        expect(result.stderr).toContain("Could not confirm the run record");
      else
        expect(
          (await loadRun(id, { home: r.home })).agent?.sessionId,
        ).toBeNull();
    },
    SLOW,
  );
}
