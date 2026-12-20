import { afterAll, expect, test } from "bun:test";
import { createSupervisor, supervise } from "../src/supervisor";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  STILL_OFF,
  firstTurn,
  correction,
  resumed,
} from "./implementation-fixtures";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-implement-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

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
