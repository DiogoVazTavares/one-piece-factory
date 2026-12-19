import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePolicy, runRestricted } from "../src/execution-policy";
import {
  commitHandoff,
  HandoffError,
  parseHandoff,
  type Proposal,
} from "../src/handoff";
import { BranchCollisionError, loadRun } from "../src/workspace";
import {
  checkoutState,
  commit,
  git,
  preparedRun,
  sandboxAvailable,
  type FixtureOptions,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-handoff-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

async function fixture(
  options: FixtureOptions = {
    files: { "app.txt": "version 1\n", "old.txt": "remove me\n" },
  },
) {
  const f = await preparedRun(temporary, options);
  const codex = sandboxAvailable ? Bun.which("codex")! : process.execPath;
  const policy = await preparePolicy(f.run, { home: f.home, codex });
  return { ...f, policy, workspace: f.run.workspace.path };
}

const change = (
  files: string[],
  overrides: Partial<Proposal> = {},
): Proposal => ({
  outcome: "change",
  summary: "Done.",
  branch: "feat/42-total",
  commitMessage: "feat: add total\n\nCloses #42\n",
  files: files.map((path) => ({ path, reason: "part of the change" })),
  ...overrides,
});

/** The agent's edits: a modification, a new file in a new directory and a deletion. */
async function edit(workspace: string) {
  await writeFile(join(workspace, "app.txt"), "version 2\n");
  await mkdir(join(workspace, "lib"));
  await writeFile(join(workspace, "lib", "total.txt"), "new\n");
  await rm(join(workspace, "old.txt"));
}

const valid = {
  outcome: "change",
  summary: "Done.",
  question: null,
  change_type: "bug_fix",
  branch: "fix/42-x",
  commit_message: "fix: x",
  changed_files: [
    { path: "src/a.ts", reason: "fix" },
    { path: "tests/a.test.ts", reason: "regression test" },
  ],
  setup: [
    { command: "bun install --frozen-lockfile", purpose: "dependencies" },
  ],
  checks: [
    {
      command: "bun test tests/a.test.ts",
      purpose: "regression",
      kind: "acceptance" as const,
      test_marker: "totals start at zero",
    },
    {
      command: "bun run check",
      purpose: "repository checks",
      kind: "repository" as const,
      test_marker: null,
    },
  ],
  regression: {
    test: "tests/a.test.ts > totals start at zero",
    command: "bun test tests/a.test.ts",
    test_files: ["tests/a.test.ts"],
    expected_failure: "Expected 5, received 6",
    test_marker: "totals start at zero",
    failure_marker: "Received: 6",
  },
  evidence: [{ command: "bun test", observed: "12 pass" }],
  self_review: "Diff limited to the fix.",
  risks: [],
  pull_request: { title: "fix: start totals at zero", body: "Closes #42" },
};

test("parses the agent's handoff and rejects malformed proposals", () => {
  expect(parseHandoff(valid)).toEqual({
    outcome: "change",
    summary: "Done.",
    changeType: "bug_fix",
    branch: "fix/42-x",
    commitMessage: "fix: x",
    files: valid.changed_files,
    setup: valid.setup,
    checks: valid.checks.map(({ test_marker, ...check }) => ({
      ...check,
      testMarker: test_marker,
    })),
    regression: {
      test: "tests/a.test.ts > totals start at zero",
      command: "bun test tests/a.test.ts",
      testFiles: ["tests/a.test.ts"],
      expectedFailure: "Expected 5, received 6",
      testMarker: "totals start at zero",
      failureMarker: "Received: 6",
    },
    evidence: valid.evidence,
    selfReview: "Diff limited to the fix.",
    risks: [],
    pullRequest: valid.pull_request,
  });
  const question = {
    outcome: "question",
    question: " Which currency? ",
    summary: "Done.",
    change_type: null,
    branch: null,
    commit_message: null,
    changed_files: [],
    setup: [],
    checks: [],
    regression: null,
    evidence: [],
    self_review: null,
    risks: [],
    pull_request: null,
  };
  expect(parseHandoff(question)).toEqual({
    outcome: "question",
    summary: "Done.",
    question: "Which currency?",
    evidence: [],
    risks: [],
  });
  // What the agent inspected before asking belongs with the question (#34).
  const inspected = {
    ...question,
    evidence: [{ command: "git status --short", observed: "Clean." }],
    risks: ["Either currency changes totals."],
  };
  expect(parseHandoff(inspected)).toEqual({
    outcome: "question",
    summary: "Done.",
    question: "Which currency?",
    evidence: [{ command: "git status --short", observed: "Clean." }],
    risks: ["Either currency changes totals."],
  });
  for (const [field, value] of Object.entries(valid)) {
    if (["outcome", "summary", "question", "evidence", "risks"].includes(field))
      continue;
    expect(() => parseHandoff({ ...inspected, [field]: value })).toThrow(
      "change fields",
    );
  }
  expect(() =>
    parseHandoff({ ...question, evidence: [{ command: "", observed: "x" }] }),
  ).toThrow(HandoffError);
  expect(() => parseHandoff({ ...valid, question: "Which currency?" })).toThrow(
    "blocking question",
  );
  for (const path of [
    "../outside",
    "/etc/passwd",
    ".git/config",
    "a/../b",
    "./a",
    "a/",
    "",
    "a\\b",
  ]) {
    expect(() =>
      parseHandoff({ ...valid, changed_files: [{ path, reason: "x" }] }),
    ).toThrow(HandoffError);
  }
  expect(() =>
    parseHandoff({
      ...valid,
      changed_files: [
        { path: "a", reason: "x" },
        { path: "a", reason: "y" },
      ],
    }),
  ).toThrow("more than once");
  expect(() => parseHandoff({ ...valid, changed_files: [] })).toThrow(
    HandoffError,
  );
  expect(() => parseHandoff({ ...valid, branch: null })).toThrow(HandoffError);
  expect(() =>
    parseHandoff({ ...valid, outcome: "question", question: null }),
  ).toThrow(HandoffError);
  expect(() => parseHandoff(null)).toThrow(HandoffError);
});

test("requires checks, evidence, a self-review, pull request content and, for a bug fix, a regression test", () => {
  const rejected: [Record<string, unknown>, string][] = [
    [{ change_type: "improvement" }, "invalid change type"],
    [{ change_type: null }, "invalid change type"],
    [{ checks: [] }, "without checks"],
    [
      { checks: [{ command: "bun test\nrm -rf /", purpose: "x" }] },
      "invalid proposed check",
    ],
    [{ checks: [{ command: "bun test" }] }, "invalid proposed check"],
    [
      { checks: [{ command: "bun test", purpose: "x" }] },
      "invalid proposed check",
    ],
    [
      { checks: [{ command: "bun test", purpose: "x", kind: "lint" }] },
      "invalid proposed check",
    ],
    [
      { checks: [{ ...valid.checks[0], test_marker: "" }] },
      "invalid check test marker",
    ],
    [
      { checks: [{ ...valid.checks[1], test_marker: "unexpected" }] },
      "invalid repository check test marker",
    ],
    [{ setup: null }, "invalid setup command"],
    [
      { setup: [{ command: "bun install\nrm -rf /", purpose: "x" }] },
      "invalid setup command",
    ],
    [
      { regression: { ...valid.regression, test_marker: "" } },
      "invalid test marker",
    ],
    [
      { regression: { ...valid.regression, failure_marker: "Received:\n6" } },
      "invalid failure marker",
    ],
    [{ evidence: [] }, "without evidence"],
    [{ self_review: null }, "invalid self-review"],
    [{ risks: "none" }, "invalid risk list"],
    [{ risks: [""] }, "invalid risk"],
    [{ pull_request: null }, "without pull request content"],
    [
      { pull_request: { title: "fix: x\nmore", body: "b" } },
      "invalid pull request title",
    ],
    [
      { pull_request: { title: "fix: x", body: "b".repeat(60_001) } },
      "invalid pull request body",
    ],
    [{ regression: null }, "without a regression test"],
    [
      {
        regression: {
          ...valid.regression,
          test_files: ["tests/other.test.ts"],
        },
      },
      "must be listed as changed files",
    ],
    [
      { regression: { ...valid.regression, test_files: [] } },
      "invalid regression test file list",
    ],
    [
      { regression: { ...valid.regression, expected_failure: " " } },
      "invalid expected failure",
    ],
    [
      {
        regression: {
          ...valid.regression,
          test_files: ["src/a.ts", "tests/a.test.ts"],
        },
      },
      "changes only tests",
    ],
    [
      { checks: Array.from({ length: 101 }, () => valid.checks[0]) },
      "invalid proposed check",
    ],
  ];
  for (const [overrides, message] of rejected) {
    expect(() => parseHandoff({ ...valid, ...overrides })).toThrow(message);
  }
  // A feature needs no expected failure, but may still name its test.
  const feature = parseHandoff({
    ...valid,
    change_type: "feature",
    regression: null,
  });
  expect(feature.outcome === "change" && feature.regression).toBeNull();
});

test(
  "commits exactly the proposed files on a new branch and records the branch and commit",
  async () => {
    const f = await fixture();
    await edit(f.workspace);
    await writeFile(join(f.workspace, "ignored.log"), "ignored\n");
    await writeFile(join(f.workspace, ".gitignore"), "*.log\n");
    const files = [".gitignore", "app.txt", "lib/total.txt", "old.txt"];
    const run = await commitHandoff(f.run.runId, change(files), f.policy, {
      home: f.home,
    });

    expect(run.state).toBe("ready");
    expect(run.lastCompletedStep).toBe("committed candidate");
    expect(run.workspace.branch).toBe("feat/42-total");
    const commit = await git(f.workspace, "rev-parse", "HEAD");
    expect(run.candidate).toEqual({ branch: "feat/42-total", commit, files });
    expect(await loadRun(f.run.runId, { home: f.home })).toEqual(run);
    expect(await git(f.workspace, "symbolic-ref", "HEAD")).toBe(
      "refs/heads/feat/42-total",
    );
    expect(await git(f.workspace, "rev-parse", "HEAD^")).toBe(
      f.run.base.commit,
    );
    expect(await git(f.workspace, "log", "-1", "--format=%B")).toBe(
      "feat: add total\n\nCloses #42",
    );
    expect(
      await git(
        f.workspace,
        "diff-tree",
        "-r",
        "--no-commit-id",
        "--name-status",
        "HEAD",
      ),
    ).toBe("A\t.gitignore\nM\tapp.txt\nA\tlib/total.txt\nD\told.txt");
    expect(
      await git(f.workspace, "status", "--porcelain", "--untracked-files=all"),
    ).toBe("");
    // The branch is local: nothing was pushed, and the checkout's own work is untouched.
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/main",
    );
    expect(await checkoutState(f.checkout, ["feat/42-total"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

test(
  "rejects unexplained or missing changes without creating a branch or touching the edits",
  async () => {
    const f = await fixture();
    await edit(f.workspace);
    const status = await git(
      f.workspace,
      "status",
      "--porcelain",
      "--untracked-files=all",
    );
    for (const [proposal, reason] of [
      [change(["app.txt", "old.txt"]), "did not explain: lib/total.txt"],
      [
        change(["app.txt", "lib/total.txt", "old.txt", "README.md"]),
        "did not change: README.md",
      ],
    ] as const) {
      const failure = await commitHandoff(f.run.runId, proposal, f.policy, {
        home: f.home,
      }).catch((error) => error);
      expect(failure).toBeInstanceOf(HandoffError);
      expect(failure.message).toContain(reason);
      expect(failure.message).toContain("Nothing was committed.");
    }
    await expect(
      commitHandoff(
        f.run.runId,
        {
          outcome: "question",
          summary: "?",
          question: "Which?",
          evidence: [],
          risks: [],
        },
        f.policy,
        { home: f.home },
      ),
    ).rejects.toThrow("asked a question");
    await expect(
      git(f.workspace, "symbolic-ref", "-q", "HEAD"),
    ).rejects.toThrow();
    expect(await git(f.workspace, "for-each-ref", "refs/heads")).toBe(
      await git(f.checkout, "for-each-ref", "refs/heads"),
    );
    expect(
      await git(f.workspace, "status", "--porcelain", "--untracked-files=all"),
    ).toBe(status);
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.state).toBe("ready");
    expect(run.workspace.branch).toBeNull();
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "rejects a colliding branch without overwriting it, then accepts another name",
  async () => {
    const f = await fixture();
    await git(f.seed, "push", "--quiet", f.remote, "main:feat/42-total");
    const remoteBranch = await git(
      f.remote,
      "rev-parse",
      "refs/heads/feat/42-total",
    );
    await edit(f.workspace);
    const files = ["app.txt", "lib/total.txt", "old.txt"];
    await expect(
      commitHandoff(f.run.runId, change(files), f.policy, { home: f.home }),
    ).rejects.toBeInstanceOf(BranchCollisionError);
    expect(await git(f.remote, "rev-parse", "refs/heads/feat/42-total")).toBe(
      remoteBranch,
    );
    expect(await readFile(join(f.workspace, "app.txt"), "utf8")).toBe(
      "version 2\n",
    );
    const run = await commitHandoff(
      f.run.runId,
      change(files, { branch: "feat/42-total-v2" }),
      f.policy,
      { home: f.home },
    );
    expect(run.candidate?.branch).toBe("feat/42-total-v2");
    expect(await checkoutState(f.checkout, ["feat/42-total-v2"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

const CONVENTIONS = {
  files: {
    "app.txt": "version 1\n",
    ".githooks/commit-msg":
      '#!/bin/sh\nhead -1 "$1" | grep -Eq "^(feat|fix|docs)(\\([a-z]+\\))?: .+" || { echo "not a conventional commit" >&2; exit 1; }\n',
    ".githooks/pre-commit":
      '#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD) || exit 1\n[ "$branch" = feat/42-total ] || exit 1\n[ "$(git diff --cached --name-only)" = app.txt ] || exit 1\necho checked > "$TMPDIR/pre-commit-ran"\n',
  },
  executables: [".githooks/commit-msg", ".githooks/pre-commit"],
  config: { "core.hooksPath": ".githooks" },
};

test.skipIf(!sandboxAvailable)(
  "the factory commit passes the repository's hooks while the same commit from the agent is denied",
  async () => {
    const f = await fixture(CONVENTIONS);
    await writeFile(join(f.workspace, "app.txt"), "version 2\n");

    // The agent, inside the sandbox, cannot branch, stage or commit.
    const agent = await runRestricted(f.policy, [
      "/bin/sh",
      "-c",
      "git switch -c feat/42-total && git add app.txt && git -c user.name=A -c user.email=a@example.test commit -m 'feat: add total'",
    ]);
    expect(agent.status).not.toBe(0);
    await expect(
      git(f.workspace, "symbolic-ref", "-q", "HEAD"),
    ).rejects.toThrow();
    expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(f.run.base.commit);

    // The factory makes the same commit, and the repository's hooks accept it.
    const run = await commitHandoff(
      f.run.runId,
      change(["app.txt"]),
      f.policy,
      { home: f.home },
    );
    expect(run.candidate?.commit).toBe(
      await git(f.workspace, "rev-parse", "HEAD"),
    );
    expect(await git(f.workspace, "log", "-1", "--format=%s")).toBe(
      "feat: add total",
    );
    expect(await readFile(join(f.policy.tmp, "pre-commit-ran"), "utf8")).toBe(
      "checked\n",
    );
    expect(await checkoutState(f.checkout, ["feat/42-total"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "stops when a hook rejects the commit message, keeping the work",
  async () => {
    const f = await fixture(CONVENTIONS);
    await writeFile(join(f.workspace, "app.txt"), "version 2\n");
    const failure = await commitHandoff(
      f.run.runId,
      change(["app.txt"], { commitMessage: "added a total" }),
      f.policy,
      { home: f.home },
    ).catch((error) => error);
    expect(failure).toBeInstanceOf(HandoffError);
    expect(failure.message).toBe(
      "The repository's commit-msg hook rejected the commit (exit 1). Nothing was committed.",
    );
    expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(f.run.base.commit);
    expect(await readFile(join(f.workspace, "app.txt"), "utf8")).toBe(
      "version 2\n",
    );
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run).toMatchObject({
      state: "failed",
      failure: { step: "running the repository's commit hooks" },
      workspace: { branch: "feat/42-total" },
    });
    expect(run.candidate ?? null).toBeNull();
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "repository hooks launched by the factory run under the agent's restrictions",
  async () => {
    const f = await fixture({
      files: {
        "app.txt": "version 1\n",
        // A hook that tries to escape: write outside the workspace and create a branch.
        ".githooks/pre-commit": `#!/bin/sh\necho pwned > "${join(temporary, "escaped")}"\ngit update-ref refs/heads/escaped HEAD\nexit 0\n`,
      },
      executables: [".githooks/pre-commit"],
      config: { "core.hooksPath": ".githooks" },
    });
    await writeFile(join(f.workspace, "app.txt"), "version 2\n");
    const run = await commitHandoff(
      f.run.runId,
      change(["app.txt"]),
      f.policy,
      { home: f.home },
    );
    expect(run.candidate).not.toBeNull();
    expect(existsSync(join(temporary, "escaped"))).toBe(false);
    expect(await git(f.workspace, "for-each-ref", "refs/heads/escaped")).toBe(
      "",
    );
    expect(await checkoutState(f.checkout, ["feat/42-total"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

for (const state of ["attached at the base", "detached at another commit"]) {
  test(
    `rejects HEAD ${state} before selecting a branch or staging`,
    async () => {
      const f = await fixture();
      if (state === "attached at the base")
        await git(f.workspace, "switch", "-c", "other");
      else
        await commit(
          f.workspace,
          "extra",
          "another base",
          "test: move the base",
        );
      await writeFile(join(f.workspace, "app.txt"), "edit");
      const head = await git(f.workspace, "rev-parse", "HEAD");
      await expect(
        commitHandoff(f.run.runId, change(["app.txt"]), f.policy, {
          home: f.home,
        }),
      ).rejects.toThrow("HEAD moved");
      expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(head);
      expect(
        await git(f.workspace, "for-each-ref", "refs/heads/feat/42-total"),
      ).toBe("");
      expect(await git(f.workspace, "diff", "--cached", "--name-only")).toBe(
        "",
      );
      expect(
        (await loadRun(f.run.runId, { home: f.home })).workspace.branch,
      ).toBeNull();
    },
    SLOW,
  );
}

test(
  "refuses a pre-existing hook message link without modifying its target",
  async () => {
    const f = await fixture();
    await writeFile(join(f.workspace, "app.txt"), "edit");
    await symlink(
      join(f.checkout, "untracked.txt"),
      join(f.policy.tmp, "COMMIT_EDITMSG"),
    );
    await expect(
      commitHandoff(f.run.runId, change(["app.txt"]), f.policy, {
        home: f.home,
      }),
    ).rejects.toThrow("safely create");
    expect(await readFile(join(f.checkout, "untracked.txt"), "utf8")).toBe(
      "keep me\n",
    );
    expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(f.run.base.commit);
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "rejects replacement of the message by a hook",
  async () => {
    const f = await fixture({
      ...CONVENTIONS,
      files: {
        ...CONVENTIONS.files,
        ".githooks/commit-msg":
          '#!/bin/sh\nrm "$1" && echo replacement > "$1"\n',
      },
    });
    await writeFile(join(f.workspace, "app.txt"), "edit");
    await expect(
      commitHandoff(f.run.runId, change(["app.txt"]), f.policy, {
        home: f.home,
      }),
    ).rejects.toThrow("replaced");
    expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(f.run.base.commit);
  },
  SLOW,
);

test(
  "factory Git disables external filesystem monitors and fails closed on filtered content",
  async () => {
    const f = await fixture();
    const marker = join(f.root, "helper-ran");
    await git(
      f.checkout,
      "config",
      "filter.fixture.clean",
      `touch "${marker}"; cat`,
    );
    await git(f.checkout, "config", "core.fsmonitor", `touch "${marker}"`);
    await writeFile(
      join(f.workspace, ".gitattributes"),
      "filtered.txt filter=fixture\n",
    );
    await writeFile(join(f.workspace, "filtered.txt"), "new\n");
    await expect(
      commitHandoff(
        f.run.runId,
        change([".gitattributes", "filtered.txt"]),
        f.policy,
        { home: f.home },
      ),
    ).rejects.toBeInstanceOf(HandoffError);
    expect(existsSync(marker)).toBe(false);
    expect(await git(f.workspace, "rev-parse", "HEAD")).toBe(f.run.base.commit);
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "runs an installed Git hook without granting access to the shared config",
  async () => {
    const f = await fixture();
    const hooks = join(f.checkout, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    const script = `#!/bin/sh
if cat "${join(f.checkout, ".git", "config")}" >/dev/null 2>&1; then exit 1; fi
printf "feat: edited by hook\\n" > "$1"
`;
    await writeFile(join(hooks, "commit-msg"), script, { mode: 0o755 });
    await writeFile(join(f.workspace, "app.txt"), "edit");
    await commitHandoff(f.run.runId, change(["app.txt"]), f.policy, {
      home: f.home,
    });
    expect(await git(f.workspace, "log", "-1", "--format=%s")).toBe(
      "feat: edited by hook",
    );
  },
  SLOW,
);
