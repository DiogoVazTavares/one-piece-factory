import { afterAll, expect, test } from "bun:test";
import { createSupervisor, supervise } from "../src/supervisor";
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
import { ImplementationError, implementIssue } from "../src/implement";
import { correctionPrompt } from "../src/correction";
import { createProgress } from "../src/progress";
import { ExistingWorkError, loadRun, prepareWorkspace } from "../src/workspace";
import {
  checkoutFixture,
  checkoutState,
  eligible,
  git,
  installFakeCodex,
  preparedRun,
  SESSION,
  url,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-implement-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

// A shell project, so the factory's verification can run its checks in tests.
const FILES = {
  "total.sh": "echo $(( $1 + $2 + 1 ))\n",
  "check.sh":
    'for t in tests/*.sh; do sh "$t" || exit 1; done\necho "all tests passed"\n',
  "tests/number.sh":
    'echo "test: prints a number"\ncase "$(sh total.sh 1 1)" in *[!0-9]*|"") exit 1;; esac\n',
};
const FIXED = "echo $(( $1 + $2 ))\n";
const ZERO_TEST =
  'echo "test: totals start at zero"\ngot=$(sh total.sh 2 3)\n[ "$got" = 5 ] || { echo "Expected 5, received $got"; exit 1; }\n';
const EDITS = { "total.sh": FIXED, "tests/zero.sh": ZERO_TEST };

const change = {
  outcome: "change",
  summary: "Totals now start at zero.",
  question: null,
  change_type: "bug_fix",
  branch: "fix/42-zero-total",
  commit_message: "fix: start totals at zero\n\nCloses #42\n",
  changed_files: [
    { path: "total.sh", reason: "start the sum at zero" },
    { path: "tests/zero.sh", reason: "regression test" },
  ],
  setup: [],
  checks: [
    {
      command: "sh check.sh",
      purpose: "full test suite",
      kind: "repository",
      test_marker: null,
    },
  ],
  regression: {
    test: "tests/zero.sh",
    command: "sh tests/zero.sh",
    test_files: ["tests/zero.sh"],
    expected_failure: "Expected 5, received 6",
    test_marker: "test: totals start at zero",
    failure_marker: "Expected 5, received 6",
  },
  evidence: [{ command: "sh check.sh", observed: "all tests passed" }],
  self_review: "Only the initial value changed.",
  risks: ["Callers relying on the old offset change behavior."],
  pull_request: { title: "fix: start totals at zero", body: "Closes #42" },
};
const question = {
  outcome: "question",
  summary: "The issue allows two rounding rules.",
  question: "Should totals round half up or half to even?",
  change_type: null,
  branch: null,
  commit_message: null,
  changed_files: [],
  setup: [],
  checks: [],
  regression: null,
  evidence: [
    { command: "rg rounding", observed: "No rounding rule is documented." },
  ],
  self_review: null,
  risks: ["Rounding could affect totals."],
  pull_request: null,
};

const started = { type: "thread.started", thread_id: SESSION };
// A command the agent ran to inspect the repository, as Codex reports it.
const inspected = {
  type: "item.completed",
  item: {
    id: "item_5",
    type: "command_execution",
    command: "rg rounding",
    aggregated_output: "",
    exit_code: 1,
    status: "completed",
  },
};
const message = (result: unknown) => ({
  type: "item.completed",
  item: { id: "item_9", type: "agent_message", text: JSON.stringify(result) },
});
const completed = {
  type: "turn.completed",
  usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 300 },
};
const work = [
  started,
  { type: "turn.started" },
  {
    type: "item.started",
    item: {
      id: "item_1",
      type: "todo_list",
      items: [
        { text: "PRIVATE_PLAN_MARKER", completed: false },
        { text: "b", completed: false },
      ],
    },
  },
  {
    type: "item.started",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "bun test PRIVATE_ARGUMENT_MARKER",
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "bun test PRIVATE_ARGUMENT_MARKER",
      aggregated_output: "PRIVATE_OUTPUT_MARKER",
      exit_code: 1,
      status: "failed",
    },
  },
  {
    type: "item.started",
    item: {
      id: "item_3",
      type: "collab_tool_call",
      tool: "spawn_agent",
      prompt: "PRIVATE_PROMPT_MARKER",
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_4",
      type: "file_change",
      changes: [
        { path: "PRIVATE_PATH_MARKER", kind: "update" },
        { path: "b", kind: "add" },
      ],
      status: "completed",
    },
  },
  {
    type: "item.updated",
    item: {
      id: "item_1",
      type: "todo_list",
      items: [
        { text: "PRIVATE_PLAN_MARKER", completed: true },
        { text: "b", completed: false },
      ],
    },
  },
];
const comments = async () => [
  {
    author: "maintainer",
    createdAt: "2026-12-18T00:00:00Z",
    body: "Totals must start at zero, not one.",
  },
];

async function fixture(scenario: Record<string, unknown>) {
  const f = await preparedRun(temporary, {
    files: FILES,
    branches: ["fix/42-taken"],
  });
  const fake = await installFakeCodex(f.root, scenario);
  const output: string[] = [];
  const progress = createProgress({
    mode: "plain",
    write: (text) => output.push(text),
    clock: () => 0,
  });
  const options = {
    home: f.home,
    progress,
    policy: { codex: fake.codex, codexHome: fake.codexHome },
    readComments: comments,
  };
  return { ...f, ...fake, output, options };
}

test(
  "commits the agent's proposed change from a brief built from the issue, with progress from events only",
  async () => {
    const f = await fixture({
      edits: EDITS,
      events: [...work, completed, message(change)],
    });
    const result = await implementIssue(f.run, f.options);
    if (result.outcome !== "candidate") throw new Error("expected a candidate");

    const { run } = result;
    expect(run.state).toBe("ready");
    expect(run.candidate).toEqual({
      branch: "fix/42-zero-total",
      commit: await git(run.workspace.path, "rev-parse", "HEAD"),
      files: ["tests/zero.sh", "total.sh"],
    });
    expect(await git(run.workspace.path, "show", "HEAD:total.sh")).toBe(
      FIXED.trim(),
    );
    // The factory verified the exact commit it created, and the record points at that evidence.
    expect(result.verification).toMatchObject({
      outcome: "verified",
      reasons: [],
      base: f.run.base.commit,
      candidate: run.candidate!.commit,
    });
    expect(result.verification.regression).toMatchObject({
      base: { result: "reproduced" },
      candidate: { result: "passed" },
    });
    expect(run.verification).toEqual({
      attempt: 1,
      candidate: run.candidate!.commit,
      outcome: "verified",
      file: join(f.home, "runs", run.runId, "verification", "1.json"),
    });
    expect(run.lastCompletedStep).toBe("verified candidate");
    // A first-pass success needs no correction.
    expect(result.correction).toBeNull();
    expect(run.correction).toBeUndefined();
    expect(await git(run.workspace.path, "rev-parse", "HEAD^")).toBe(
      f.run.base.commit,
    );
    expect(result.handoff.regression?.testFiles).toEqual(["tests/zero.sh"]);
    expect(result.record).toBe(join(f.home, "runs", run.runId, "run.json"));

    // One session receives the brief on stdin: the issue, its comments, the boundaries and the occupied branches.
    const execs = (await f.calls()).filter((call) => call.args[0] === "exec");
    expect(execs).toHaveLength(1);
    const brief = execs[0]!.stdin;
    expect(brief).toBe(
      await readFile(join(f.home, "runs", run.runId, "brief.md"), "utf8"),
    );
    for (const text of [
      "issue #42 of example/project",
      "Title: A feature",
      "Totals must start at zero, not one.",
      "- fix/42-taken",
      "- main",
      "Do not create branches, stage, commit, push or open pull requests",
      "native helper agents",
      'outcome "question"',
      "You may include evidence and risks",
      "Use empty arrays for changed_files, setup and checks",
    ]) {
      expect(brief).toContain(text);
    }

    const progress = f.output.join("");
    expect(progress).toBe(
      [
        "[00:00] Preparing the restricted environment",
        "[00:00] Confirming the ChatGPT sign-in and sandbox restrictions, then starting Codex",
        "[00:00] Codex session started",
        "[00:00] Plan: 0 of 2 steps done",
        "[00:00] Running bun test",
        "[00:00] bun test exited with status 1",
        "[00:00] Starting a helper agent",
        "[00:00] Edited 2 files",
        "[00:00] Plan: 1 of 2 steps done",
        "[00:00] Codex finished: 1 command, 1 failed, 2 files edited, 1 helper, 1,200 input and 300 output tokens",
        "[00:00] Validating the agent's result",
        "[00:00] Checking the proposed files and committing them on fix/42-zero-total",
        "[00:00] Verifying the candidate independently in clean copies",
        "[00:00] Inspecting the candidate commit and the proposed commands",
        "[00:00] Original code with the test changes: preparing a clean copy",
        "[00:00] Original code with the test changes: the regression test failed as expected",
        "[00:00] Candidate: preparing a clean copy",
        "[00:00] Candidate: the regression test passed",
        "[00:00] Candidate: check 1 of 1",
        "[00:00] Independent verification passed",
        "",
      ].join("\n"),
    );
    expect(progress).not.toContain("PRIVATE_");
    expect(await checkoutState(f.checkout, ["fix/42-zero-total"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

test(
  "a malformed result stops before any Git write and keeps the agent's edits",
  async () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        { ...change, question: question.question },
        "The agent proposed a change with a blocking question.",
      ],
      [
        { ...change, checks: [] },
        "The agent proposed a change without checks for the factory to run.",
      ],
      [
        { ...change, regression: null },
        "The agent proposed a bug fix without a regression test and expected failure.",
      ],
      [
        {
          ...change,
          change_type: "feature",
          regression: null,
          changed_files: [change.changed_files[0]],
        },
        "The workspace has changes the agent did not explain: tests/zero.sh. Nothing was committed.",
      ],
    ];
    for (const [result, reason] of cases) {
      const f = await fixture({
        edits: EDITS,
        events: [started, completed, message(result)],
      });
      const failure = await implementIssue(f.run, f.options).catch(
        (error) => error,
      );
      expect(failure).toBeInstanceOf(ImplementationError);
      expect(failure.message).toBe(reason);
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.state).toBe("failed");
      expect(run.workspace.branch).toBeNull();
      expect(run.lastCompletedStep).toBe("agent returned a result");
      expect(failure.step).toBe(run.state === "failed" ? run.failure.step : "");
      expect(
        await git(run.workspace.path, "symbolic-ref", "-q", "HEAD").catch(
          () => "detached",
        ),
      ).toBe("detached");
      expect(await readFile(join(run.workspace.path, "total.sh"), "utf8")).toBe(
        FIXED,
      );
      expect(
        await git(run.workspace.path, "for-each-ref", "refs/heads/fix"),
      ).toBe("");
      expect(await checkoutState(f.checkout)).toEqual(f.before);
    }
  },
  SLOW,
);

test(
  "an unresolved product decision records one question and preserves the work",
  async () => {
    const f = await fixture({
      edits: { "notes.md": "investigation\n" },
      events: [started, inspected, completed, message(question)],
    });
    const result = await implementIssue(f.run, f.options);
    expect(result).toMatchObject({ observedCommands: 1 });
    expect(result).toMatchObject({
      outcome: "question",
      question: "Should totals round half up or half to even?",
      summary: "The issue allows two rounding rules.",
      evidence: [
        { command: "rg rounding", observed: "No rounding rule is documented." },
      ],
      risks: ["Rounding could affect totals."],
    });

    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run).toMatchObject({
      state: "needs-clarification",
      question: "Should totals round half up or half to even?",
      lastCompletedStep: "agent asked a question",
      failure: null,
    });
    expect(run.agent?.commands).toBe(1);
    expect(run.workspace.branch).toBeNull();
    expect(await readFile(join(run.workspace.path, "notes.md"), "utf8")).toBe(
      "investigation\n",
    );
    // A repeat submission reports the waiting question instead of starting again.
    const repeat = await prepareWorkspace(eligible, {
      home: f.home,
      cwd: f.checkout,
    }).catch((error) => error);
    expect(repeat).toBeInstanceOf(ExistingWorkError);
    expect(repeat.message).toContain("(needs-clarification");
    expect(repeat.message).toContain(
      "The agent asked: Should totals round half up or half to even?",
    );
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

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
  "stops and records the step when the issue cannot be read, the deadline passed or Codex fails",
  async () => {
    const unreadable = await fixture({
      events: [started, completed, message(change)],
    });
    const failure = await implementIssue(unreadable.run, {
      ...unreadable.options,
      readComments: async () => {
        throw new (await import("../src/eligibility")).EligibilityError(
          "Cannot read the comments.",
        );
      },
    }).catch((error) => error);
    expect(failure.message).toBe("Cannot read the comments.");
    expect(
      (await loadRun(unreadable.run.runId, { home: unreadable.home })).failure,
    ).toEqual({
      step: "reading the issue",
      reason: "Cannot read the comments.",
    });
    expect(
      (await unreadable.calls()).map((call) => call.args[0]),
    ).not.toContain("exec");

    const late = await fixture({
      events: [started, completed, message(change)],
    });
    const expired = await implementIssue(late.run, {
      ...late.options,
      deadline: new Date(Date.now() - 1000),
    }).catch((error) => error);
    expect(expired.message).toContain(
      "deadline passed before Codex could start",
    );
    expect(await late.calls()).toEqual([]);

    const limited = await fixture({
      events: [
        started,
        {
          type: "turn.failed",
          error: { message: "You've hit your usage limit. PRIVATE_DIAGNOSTIC" },
        },
      ],
      exit: 1,
    });
    const quota = await implementIssue(limited.run, limited.options).catch(
      (error) => error,
    );
    expect(quota.message).toContain("usage limit reached");
    expect(quota.message).not.toContain("PRIVATE_DIAGNOSTIC");
    const run = await loadRun(limited.run.runId, { home: limited.home });
    expect(run).toMatchObject({
      state: "failed",
      failure: { step: "running Codex" },
    });
    expect(run.agent?.sessionId).toBe(SESSION);
    expect(existsSync(run.workspace.path)).toBe(true);
  },
  SLOW,
);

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
  "time spent signing in counts against the deadline and can prevent exec",
  async () => {
    const f = await fixture({
      edits: EDITS,
      events: [started, completed, message(change)],
    });
    const start = new Date();
    const deadline = new Date(start.getTime() + 10_000);
    // Advance the clock when the fake CLI has begun the authentication sequence.
    const now = () =>
      existsSync(join(f.bin, "calls.jsonl")) ? deadline : start;
    expect(
      implementIssue(f.run, { ...f.options, deadline, now }),
    ).rejects.toThrow("deadline passed before Codex could start");
    const calls = (await f.calls()).map((call) => call.args[0]);
    expect(calls).toContain("login");
    expect(calls).not.toContain("exec");
    expect((await loadRun(f.run.runId, { home: f.home })).state).toBe("failed");
  },
  SLOW,
);

test(
  "a result that expires during validation cannot create a branch or commit",
  async () => {
    const f = await fixture({
      edits: EDITS,
      events: [started, completed, message(change)],
    });
    const start = new Date();
    const deadline = new Date(start.getTime() + 10_000);
    const now = () =>
      f.output.some((line) => line.includes("Validating")) ? deadline : start;
    expect(
      implementIssue(f.run, { ...f.options, deadline, now }),
    ).rejects.toThrow("deadline");
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.state).toBe("failed");
    expect(run.workspace.branch).toBeNull();
    expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(
      run.base!.commit,
    );
    expect(await readFile(join(run.workspace.path, "total.sh"), "utf8")).toBe(
      FIXED,
    );
  },
  SLOW,
);

test(
  "the CSV brief includes the decision on the closed blocker, even in another repository",
  async () => {
    const f = await fixture({
      events: [started, inspected, completed, message(question)],
    });
    const blocker = {
      number: 41,
      state: "closed",
      url: "https://github.com/example/spec/issues/41",
      title: "Choose CSV columns",
      body: "Choose the order.",
    };
    await writeFile(
      f.run.issue.snapshot,
      JSON.stringify({
        ...eligible.snapshot,
        title: "Export orders as CSV",
        body: "Use the columns from the blocker.",
        dependencies: [blocker],
      }),
    );
    await implementIssue(f.run, {
      ...f.options,
      readComments: async (repo, number) => {
        if (number === 42) return [];
        expect(repo.nameWithOwner).toBe("example/spec");
        expect(number).toBe(41);
        return [
          { author: "maintainer", createdAt: null, body: "Use sku,quantity." },
        ];
      },
    });
    const brief = (await f.calls()).find(
      (call) => call.args[0] === "exec",
    )!.stdin;
    for (const text of [
      blocker.url,
      blocker.title,
      blocker.body,
      "Use sku,quantity.",
    ])
      expect(brief).toContain(text);
  },
  SLOW,
);

test(
  "oversized discussion stops before Codex and records an actionable reason",
  async () => {
    const f = await fixture({});
    const readComments = async () => [
      { author: "maintainer", createdAt: null, body: "x".repeat(60_001) },
    ];
    expect(
      implementIssue(f.run, { ...f.options, readComments }),
    ).rejects.toThrow("discussion exceeds");
    expect(await f.calls()).toEqual([]);
    expect(
      (await loadRun(f.run.runId, { home: f.home })).failure?.reason,
    ).toContain("Shorten");
  },
  SLOW,
);

const cli = resolve(import.meta.dir, "../src/cli.ts");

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

test(
  "a buffered quota event cannot override an earlier interrupt",
  async () => {
    const f = await fixture({
      events: [started, { type: "error", message: "usage limit" }],
    });
    const supervisor = createSupervisor({
      deadline: new Date(Date.now() + SLOW),
    });
    const progress = {
      ...f.options.progress,
      event() {
        supervisor.stop("interrupted");
      },
    };
    expect(
      supervise(supervisor, () =>
        implementIssue(f.run, { ...f.options, progress }),
      ),
    ).rejects.toThrow("interrupted");
    expect(await loadRun(f.run.runId, { home: f.home })).toMatchObject({
      failure: { stoppedBy: "interrupted" },
    });
  },
  SLOW,
);

for (const result of [question, change]) {
  test(
    `a stop during the final ${result.outcome} write wins over normal reporting`,
    async () => {
      const f = await fixture({
        edits: EDITS,
        events: [started, inspected, completed, message(result)],
      });
      const supervisor = createSupervisor({
        deadline: new Date(Date.now() + SLOW),
      });
      const record = join(f.home, "runs", f.run.runId, "run.json");
      // saveRun asks for a timestamp immediately before each atomic write.
      const now = () => {
        const current = JSON.parse(readFileSync(record, "utf8"));
        const branch = join(f.checkout, ".git/refs/heads", change.branch);
        const committed =
          existsSync(branch) &&
          readFileSync(branch, "utf8").trim() !== f.run.base.commit;
        if (
          result === question
            ? current.lastCompletedStep === "agent returned a result"
            : committed
        ) {
          supervisor.stop("interrupted");
        }
        return new Date();
      };
      expect(
        supervise(supervisor, () =>
          implementIssue(f.run, { ...f.options, now }),
        ),
      ).rejects.toThrow("interrupted");
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run).toMatchObject({
        state: "failed",
        failure: { stoppedBy: "interrupted" },
      });
      if (result === change)
        expect(run.candidate?.commit).toBe(
          await git(run.workspace.path, "rev-parse", "HEAD"),
        );
    },
    SLOW,
  );
}

test(
  "an interrupt after fetch removes the run's base ref when no workspace exists",
  async () => {
    const f = await checkoutFixture(temporary);
    const supervisor = createSupervisor({
      deadline: new Date(Date.now() + SLOW),
    });
    const now = () => {
      if (existsSync(join(f.checkout, ".git/refs/one-piece/runs")))
        supervisor.stop("interrupted");
      return new Date();
    };
    expect(
      supervise(supervisor, () =>
        prepareWorkspace(eligible, { cwd: f.checkout, home: f.home, now }),
      ),
    ).rejects.toThrow("interrupted");
    expect(await git(f.checkout, "for-each-ref", "refs/one-piece/runs")).toBe(
      "",
    );
  },
  SLOW,
);

// ---------------------------------------------------------------------------------------------
// One correction

/** A first attempt whose fix leaves the defect in place, so its regression test still fails. */
const STILL_OFF = "echo $(( $1 + $2 + 1 - 0 ))\n";
const firstTurn = {
  edits: { ...EDITS, "total.sh": STILL_OFF },
  events: [...work, completed, message(change)],
};
const correction = {
  ...change,
  commit_message: "fix: remove the remaining offset\n\nCloses #42\n",
  evidence: [
    {
      command: "sh tests/zero.sh",
      observed: "passes after removing the offset",
    },
  ],
};
const resumed = (
  result: unknown,
  edits: Record<string, string | null> = { "total.sh": FIXED },
  events: unknown[] = [started, completed, message(result)],
) => ({ edits, events });

test(
  "a fixable failure goes back to the recorded session once, and only fresh evidence on the new commit verifies it",
  async () => {
    const f = await fixture({ ...firstTurn, resume: resumed(correction) });
    const preferences = { model: "correction-model", effort: "low" };
    const result = await implementIssue(f.run, { ...f.options, preferences });
    if (result.outcome !== "candidate" || !result.correction)
      throw new Error("expected a corrected candidate");

    const {
      run,
      correction: { rejected },
    } = result;
    const first = rejected.candidate;
    const prompt = correctionPrompt(
      {
        ...f.run,
        candidate: {
          branch: change.branch,
          commit: first,
          files: rejected.files,
        },
      },
      result.correction.handoff,
      rejected,
      new Date(29_000),
      new Date(0),
    );
    expect(prompt).toContain("about 29 seconds from now");
    expect(rejected).toMatchObject({ attempt: 1, outcome: "rejected" });
    expect(rejected.reasons[0]).toContain("The regression test tests/zero.sh");
    // The edits were committed on the same branch on top of the rejected candidate and verified afresh.
    expect(run.state).toBe("ready");
    expect(run.candidate!.branch).toBe("fix/42-zero-total");
    expect(run.candidate!.commit).not.toBe(first);
    expect(await git(run.workspace.path, "rev-parse", "HEAD^")).toBe(first);
    expect(await git(run.workspace.path, "show", "HEAD:total.sh")).toBe(
      FIXED.trim(),
    );
    expect(await git(run.workspace.path, "log", "-1", "--format=%s")).toBe(
      "fix: remove the remaining offset",
    );
    expect(result.verification).toMatchObject({
      attempt: 2,
      outcome: "verified",
      base: f.run.base.commit,
      candidate: run.candidate!.commit,
    });
    expect(result.verification.regression).toMatchObject({
      base: { result: "reproduced" },
      candidate: { result: "passed" },
    });
    expect(run.verification).toEqual({
      attempt: 2,
      candidate: run.candidate!.commit,
      outcome: "verified",
      file: join(f.home, "runs", run.runId, "verification", "2.json"),
    });
    expect(result.handoff.evidence).toEqual(correction.evidence);

    // The correction continued the recorded session by its ID with the same restrictions.
    const execs = (await f.calls()).filter((call) => call.args[0] === "exec");
    expect(execs).toHaveLength(2);
    const [initial, resume] = execs as [(typeof execs)[0], (typeof execs)[0]];
    expect(initial.args[initial.args.indexOf("-m") + 1]).toBe(
      preferences.model,
    );
    expect(initial.args).toContain('model_reasoning_effort="low"');
    expect(run.agent?.requested).toEqual(preferences);
    expect(run.correction?.agent?.requested).toEqual(preferences);
    expect(resume.args.slice(-3)).toEqual(["resume", SESSION, "-"]);
    expect(resume.args).not.toContain("--last");
    const withoutSchema = (args: string[]) =>
      args.filter((arg) => !arg.endsWith("result.schema.json"));
    expect(withoutSchema(resume.args.slice(0, -3))).toEqual(
      withoutSchema(initial.args.slice(0, -1)),
    );
    expect(resume.env.HOME).toBe(initial.env.HOME);
    expect(resume.env.CODEX_HOME).toBe(initial.env.CODEX_HOME);
    // The prompt carries the factory's observations and the rules for the one correction.
    for (const text of [
      `committed your change as ${first}`,
      "rejected it:",
      "Expected 5, received 6",
      "This is the only opportunity",
      "- [repository] `sh check.sh`",
      'branch "fix/42-zero-total"',
    ]) {
      expect(resume.stdin).toContain(text);
    }
    const feedbackFile = join(
      f.home,
      "runs",
      run.runId,
      "agent",
      "correction",
      "feedback.md",
    );
    expect(await readFile(feedbackFile, "utf8")).toBe(resume.stdin);
    expect(run.correction).toMatchObject({
      sessionId: SESSION,
      rejected: { candidate: first, attempt: 1 },
      feedbackFile,
      agent: { sessionId: SESSION, failure: null },
    });
    expect(run.agent?.sessionId).toBe(SESSION);

    const progress = f.output.join("");
    for (const text of [
      "Independent verification rejected the candidate (",
      "returning the evidence to the same Codex session for one correction",
      "Validating the agent's correction",
      "Committing the correction on fix/42-zero-total",
      "Verifying the corrected candidate independently in clean copies",
      "Independent verification passed",
    ]) {
      expect(progress).toContain(text);
    }
    expect(await checkoutState(f.checkout, ["fix/42-zero-total"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

test(
  "a second failure stops without another repair cycle and preserves the work",
  async () => {
    const f = await fixture({
      ...firstTurn,
      resume: resumed(correction, {
        "total.sh": "echo $(( $1 + $2 + 2 - 1 ))\n",
      }),
    });
    const result = await implementIssue(f.run, f.options);
    if (result.outcome !== "candidate" || !result.correction)
      throw new Error("expected a corrected candidate");
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.state).toBe("failed");
    if (run.state !== "failed") return;
    expect(run.failure.step).toBe("verifying the corrected candidate");
    expect(run.failure.reason).toStartWith(
      "Independent verification rejected the corrected candidate: The regression test tests/zero.sh",
    );
    expect(run.failure.reason).toContain("The run's one correction is used");
    expect(result.verification).toMatchObject({
      attempt: 2,
      outcome: "rejected",
      candidate: run.candidate!.commit,
    });
    expect(run.verification).toMatchObject({ attempt: 2, outcome: "rejected" });
    expect(
      (await f.calls()).filter((call) => call.args[0] === "exec"),
    ).toHaveLength(2);
    expect(
      readdirSync(join(f.home, "runs", run.runId, "verification"))
        .filter((name) => name.endsWith(".json"))
        .sort(),
    ).toEqual(["1.json", "2.json"]);
    expect(
      await git(
        run.workspace.path,
        "rev-list",
        "--count",
        `${f.run.base.commit}..fix/42-zero-total`,
      ),
    ).toBe("2");
    expect(existsSync(run.workspace.path)).toBe(true);
  },
  SLOW,
);

test(
  "a correction without edits, with a question, an unexplained file, a dropped check or another branch stops the run",
  async () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        resumed(correction, {}),
        "The agent made no edits, so the rejected candidate stands. An explanation alone cannot overturn a failed check.",
      ],
      [
        resumed(question, {}),
        "The agent did not correct the candidate: Should totals round half up or half to even?",
      ],
      [
        resumed(correction, { "total.sh": FIXED, "scratch.txt": "notes\n" }),
        "The workspace has changes the agent did not explain: scratch.txt. Nothing was committed.",
      ],
      [
        resumed({
          ...correction,
          checks: [
            {
              command: "sh tests/zero.sh",
              purpose: "only the new test",
              kind: "repository",
              test_marker: null,
            },
          ],
        }),
        "The correction removed or changed the check `sh check.sh`. Checks can be added, not removed. Nothing was committed.",
      ],
      [
        resumed({ ...correction, branch: "fix/42-other" }),
        "The correction proposed branch fix/42-other instead of fix/42-zero-total. Nothing was committed.",
      ],
    ];
    for (const [resume, reason] of cases) {
      const f = await fixture({ ...firstTurn, resume });
      const failure = await implementIssue(f.run, f.options).catch(
        (error) => error,
      );
      expect(failure).toBeInstanceOf(ImplementationError);
      expect(failure.message).toStartWith(
        "Independent verification rejected the candidate: The regression test tests/zero.sh",
      );
      expect(failure.message).toEndWith(`The correction failed: ${reason}`);
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.state).toBe("failed");
      // The rejected candidate stays the candidate, its evidence stays rejected, and the workspace keeps the edits.
      expect(run.correction?.sessionId).toBe(SESSION);
      expect(run.verification).toMatchObject({
        attempt: 1,
        outcome: "rejected",
      });
      expect(
        await git(
          run.workspace.path,
          "rev-list",
          "--count",
          `${f.run.base.commit}..fix/42-zero-total`,
        ),
      ).toBe("1");
      expect(
        (await f.calls()).filter((call) => call.args[0] === "exec"),
      ).toHaveLength(2);
    }
  },
  SLOW * 3,
);

test(
  "without a recorded session the rejection stands and no correction starts",
  async () => {
    const f = await fixture({
      edits: firstTurn.edits,
      events: [completed, message(change)],
      resume: resumed(correction),
    });
    const result = await implementIssue(f.run, f.options);
    if (result.outcome !== "candidate") throw new Error("expected a candidate");
    expect(result.correction).toBeNull();
    expect(result.run.state).toBe("failed");
    if (result.run.state !== "failed") return;
    expect(result.run.failure.reason).toEndWith(
      "No correction was attempted: the agent's Codex session was not recorded.",
    );
    expect(result.run.correction).toBeUndefined();
    expect(
      (await f.calls()).filter((call) => call.args[0] === "exec"),
    ).toHaveLength(1);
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

test(
  "a correction cannot replace a skipped acceptance test with a passing test in the same suite",
  async () => {
    const proposal = (marker: string | null) => ({
      ...change,
      change_type: "other",
      regression: null,
      checks: [
        ...change.checks,
        {
          command: "sh acceptance.sh",
          kind: "acceptance",
          purpose: "required case",
          test_marker: marker,
        },
      ],
      changed_files: [
        { path: "acceptance.sh", reason: "suite" },
        { path: "total.sh", reason: "correct total" },
      ],
    });
    for (const marker of ["unrelated case", null]) {
      const f = await fixture({
        edits: {
          "acceptance.sh":
            'echo "ok 1 - required case # SKIP"\necho "ok 2 - unrelated case"\n',
          "total.sh": STILL_OFF,
        },
        events: [started, completed, message(proposal("required case"))],
        resume: resumed(proposal(marker)),
      });
      expect(implementIssue(f.run, f.options)).rejects.toThrow(
        "removed or changed the check `sh acceptance.sh`",
      );
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.verification).toMatchObject({
        attempt: 1,
        outcome: "rejected",
      });
      expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(
        run.correction!.rejected.candidate,
      );
    }
  },
  SLOW,
);

test(
  "a resumed turn must confirm the recorded session and retain the observed identity on failure",
  async () => {
    for (const id of [null, "0190f2a4-9999-7222-8333-944455556666"]) {
      const events = id ? [{ type: "thread.started", thread_id: id }] : [];
      const f = await fixture({
        ...firstTurn,
        resume: resumed(correction, { "total.sh": FIXED }, [
          ...events,
          completed,
          message(correction),
        ]),
      });
      expect(implementIssue(f.run, f.options)).rejects.toThrow(
        id ? "different session" : "did not confirm",
      );
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.correction?.agent).toMatchObject({
        sessionId: id,
        resultFile: null,
      });
      expect(run.verification).toMatchObject({
        attempt: 1,
        outcome: "rejected",
      });
    }
  },
  SLOW,
);

test(
  "an omitted candidate file must be restored to the base before committing a correction",
  async () => {
    const path = "tests/number.sh";
    const original = {
      ...change,
      changed_files: [
        ...change.changed_files,
        { path, reason: "clarify test" },
      ],
    };
    for (const restored of [false, true]) {
      const f = await fixture({
        edits: { ...firstTurn.edits, [path]: FILES[path] + "# first edit\n" },
        events: [started, completed, message(original)],
        resume: resumed(correction, {
          "total.sh": FIXED,
          [path]: restored ? FILES[path] : FILES[path] + "# second edit\n",
        }),
      });
      if (restored) {
        const result = await implementIssue(f.run, f.options);
        expect(result.run.verification).toMatchObject({
          attempt: 2,
          outcome: "verified",
        });
        expect(result.run.candidate?.files).not.toContain(path);
      } else {
        expect(implementIssue(f.run, f.options)).rejects.toThrow(
          "differs from the agent's file list",
        );
        const run = await loadRun(f.run.runId, { home: f.home });
        expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(
          run.correction!.rejected.candidate,
        );
      }
    }
  },
  SLOW,
);

test(
  "a rejected correction commit retains the original rejection and the precise hook step",
  async () => {
    const f = await fixture({ ...firstTurn, resume: resumed(correction) });
    const hooks = join(f.checkout, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    await writeFile(
      join(hooks, "commit-msg"),
      '#!/bin/sh\nif grep -q "remaining offset" "$1"; then exit 1; fi\n',
      { mode: 0o755 },
    );
    const error = await implementIssue(f.run, f.options).catch(
      (error) => error,
    );
    expect(error).toBeInstanceOf(ImplementationError);
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.failure?.step).toBe("running the repository's commit hooks");
    expect(run.failure?.reason).toBe(error.message);
    expect(run.failure?.reason).toContain(
      "Independent verification rejected the candidate",
    );
    expect(run.failure?.reason).toContain("commit-msg hook rejected");
  },
  SLOW,
);
