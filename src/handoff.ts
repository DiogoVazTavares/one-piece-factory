// The handoff from agent to factory. The agent proposes a branch name, commit message and the
// files it changed. The factory checks the proposal against the workspace, creates the branch,
// stages exactly those files, runs the repository's commit hooks under the execution policy and
// creates the commit. Only the factory writes Git metadata.
import { constants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { runCommand } from "./command.ts";
import { runRestricted, type ExecutionPolicy } from "./execution-policy.ts";
import {
  canonical,
  factoryHome,
  loadRun,
  runPaths,
  saveRun,
  WorkspaceError,
  type ReadyRun,
  type RunRecord,
} from "./run-store.ts";
import { factoryGit } from "./factory-git.ts";
import { prepareHookView } from "./git-view.ts";
import { selectBranch } from "./workspace.ts";
import { checkpoint, RunStopped, stepFailure } from "./supervisor.ts";

export class HandoffError extends Error {}

/** Strict structured-output objects list every property as required and allow nothing else. */
function strict(properties: Record<string, object>, description?: string) {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
    ...(description ? { description } : {}),
  };
}
const nullable = (schema: object, description: string) => ({
  anyOf: [schema, { type: "null" }],
  description,
});
const string = (description: string) => ({ type: "string", description });
const strings = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});

export const CHANGE_TYPES = [
  "bug_fix",
  "feature",
  "refactor",
  "documentation",
  "other",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** The agent's final response, enforced by `codex exec --output-schema`. */
export const HANDOFF_SCHEMA = strict({
  outcome: {
    type: "string",
    enum: ["change", "question"],
    description:
      "change when files were edited and checked; question when one unresolved product decision blocks the work.",
  },
  summary: string("What was done, or what was learned before stopping."),
  question: {
    type: ["string", "null"],
    description:
      "The single blocking question, answerable without further context. Must be null for a change. With a question, every change field is null or empty; evidence and risks may describe what you inspected before asking.",
  },
  change_type: nullable(
    { type: "string", enum: [...CHANGE_TYPES] },
    "bug_fix for a reproducible defect; null for a question.",
  ),
  branch: {
    type: ["string", "null"],
    description:
      "Proposed branch name following the repository's conventions and avoiding the occupied names, or null for a question.",
  },
  commit_message: {
    type: ["string", "null"],
    description:
      "Proposed commit message following the repository's conventions, or null for a question.",
  },
  changed_files: {
    type: "array",
    description:
      "Every file added, modified or deleted in the workspace, relative to its root, including lockfiles and generated files.",
    items: strict({ path: { type: "string" }, reason: { type: "string" } }),
  },
  setup: {
    type: "array",
    description:
      "Commands that prepare a fresh copy of the repository for the checks, such as installing dependencies from the lockfile. The factory runs them, in order from the root, in every clean copy it verifies, including the original code. Empty when nothing is needed.",
    items: strict({
      command: string("One shell command line."),
      purpose: string("What it prepares."),
    }),
  },
  checks: {
    type: "array",
    description:
      "Commands the factory should run independently on the commit, from the root of a clean copy after the setup commands, to confirm the acceptance criteria and the repository's own checks.",
    items: strict({
      command: string("One shell command line."),
      purpose: string("What a pass demonstrates."),
      test_marker: {
        type: ["string", "null"],
        description:
          "For a test-based acceptance check, the unique test name on its passing result line. Null for non-test checks and repository commands.",
      },
      kind: {
        type: "string",
        enum: ["acceptance", "repository"],
        description:
          "acceptance: demonstrates the issue's acceptance criteria. repository: one of the repository's own checks, such as its test suite, linter or type checker.",
      },
    }),
  },
  regression: nullable(
    strict({
      test: string(
        "The identity of the regression test, such as a file and test name.",
      ),
      command: string(
        "One command that runs only that test, after the setup commands, and prints the test marker whether it passes or fails.",
      ),
      test_files: strings(
        "Changed files whose changes are test-only. Applied alone to the original code, they must reproduce the failure.",
      ),
      expected_failure: string(
        "The observable sign of the defect when the test runs against the original code, such as an error message or wrong value.",
      ),
      test_marker: string(
        "Exact single-line text the command prints when this test runs, passing or failing, such as the test's name. It shows the test ran.",
      ),
      failure_marker: string(
        "Exact single-line text the command prints on the original code that shows the defect, such as the assertion message or wrong value. It must not appear when the test passes.",
      ),
    }),
    "Required for bug_fix: the test that fails on the original code and passes with the change. Otherwise null unless one applies.",
  ),
  evidence: {
    type: "array",
    description:
      "What you ran and observed while working, including before asking a question.",
    items: strict({
      command: string("The command or action."),
      observed: string("The observed result."),
    }),
  },
  self_review: {
    type: ["string", "null"],
    description:
      "What reviewing the complete diff found and fixed, or null for a question.",
  },
  risks: strings(
    "Residual risks, unverified behavior or assumptions a reviewer should know about.",
  ),
  pull_request: nullable(
    strict({
      title: string(
        "A pull request title following the repository's conventions.",
      ),
      body: string(
        "A pull request description following the repository's template, linking the issue.",
      ),
    }),
    "Suggested pull request content, or null for a question.",
  ),
});

export const CHECK_KINDS = ["acceptance", "repository"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export type ChangedFile = { path: string; reason: string };
export type SetupCommand = { command: string; purpose: string };
export type Check = SetupCommand & {
  kind: CheckKind;
  testMarker: string | null;
};
export type Regression = {
  test: string;
  command: string;
  testFiles: string[];
  expectedFailure: string;
  /** Printed whenever the test runs, and printed with the defect on the original code. */
  testMarker: string;
  failureMarker: string;
};

/** What the factory needs to commit a change. */
export type Proposal = {
  outcome: "change";
  summary: string;
  branch: string;
  commitMessage: string;
  files: ChangedFile[];
};
export type ChangeHandoff = Proposal & {
  changeType: ChangeType;
  setup: SetupCommand[];
  checks: Check[];
  regression: Regression | null;
  evidence: Evidence[];
  selfReview: string;
  risks: string[];
  pullRequest: { title: string; body: string };
};
/** One blocking question. Evidence and risks report what the agent inspected before asking. */
export type QuestionHandoff = {
  outcome: "question";
  summary: string;
  question: string;
  evidence: Evidence[];
  risks: string[];
};
type Evidence = { command: string; observed: string };
export type Handoff = ChangeHandoff | QuestionHandoff;

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Bounds keep the result usable in a terminal, a run record and a GitHub pull request. */
const LIMITS = {
  line: 300,
  command: 2_000,
  text: 20_000,
  body: 60_000,
  items: 100,
};

function invalid(field: string): never {
  throw new HandoffError(`The agent's result has an invalid ${field}.`);
}

/** Non-blank text within a length limit; single-line fields reject line breaks and NUL. */
function text(
  value: unknown,
  field: string,
  max: number,
  singleLine = false,
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    value.includes("\0")
  )
    invalid(field);
  if (singleLine && /[\r\n]/.test(value)) invalid(field);
  return value.trim();
}

function list<T>(
  value: unknown,
  field: string,
  item: (entry: unknown) => T,
): T[] {
  if (!Array.isArray(value) || value.length > LIMITS.items) invalid(field);
  return value.map(item);
}

function parseCommand(value: unknown, field: string): SetupCommand {
  const entry = object(value);
  if (!entry) invalid(field);
  return {
    command: text(entry.command, field, LIMITS.command, true),
    purpose: text(entry.purpose, field, LIMITS.text),
  };
}

function parseCheck(value: unknown): Check {
  const entry = object(value);
  if (!entry) invalid("proposed check");
  const kind = entry.kind;
  if (
    typeof kind !== "string" ||
    !(CHECK_KINDS as readonly string[]).includes(kind)
  )
    invalid("proposed check");
  const command = parseCommand(entry, "proposed check");
  const testMarker =
    entry.test_marker === null
      ? null
      : text(entry.test_marker, "check test marker", LIMITS.line, true);
  if (kind === "repository" && testMarker)
    invalid("repository check test marker");
  return { ...command, kind: kind as CheckKind, testMarker };
}

function parseEvidence(value: unknown) {
  const entry = object(value);
  if (!entry) invalid("evidence");
  return {
    command: text(entry.command, "evidence", LIMITS.command),
    observed: text(entry.observed, "evidence", LIMITS.text),
  };
}

/** A repository-relative path without traversal, absolute or redundant components. */
function validPath(path: string) {
  return (
    path.length > 0 &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    posix.normalize(path) === path &&
    !path.endsWith("/") &&
    path !== "." &&
    !path.split("/").includes("..") &&
    path.split("/")[0] !== ".git"
  );
}

const present = (field: unknown) =>
  typeof field === "string" && field.trim().length > 0;

/**
 * Validates the agent's final response. Anything unexpected rejects the handoff. A change must
 * carry everything verification and publication need: checks, evidence, a self-review, risks,
 * pull request content and, for a bug fix, the regression test and its expected failure.
 */
export function parseHandoff(value: unknown): Handoff {
  const data = object(value);
  if (!data || !present(data.summary) || !Array.isArray(data.changed_files))
    throw new HandoffError(
      "The agent's result does not match the handoff format.",
    );
  const summary = text(data.summary, "summary", LIMITS.text);
  if (data.outcome === "question") {
    if (!present(data.question))
      throw new HandoffError("The agent asked a question without stating it.");
    const empty = (value: unknown) =>
      Array.isArray(value) && value.length === 0;
    if (
      data.change_type !== null ||
      data.branch !== null ||
      data.commit_message !== null ||
      data.regression !== null ||
      data.self_review !== null ||
      data.pull_request !== null ||
      !empty(data.changed_files) ||
      !empty(data.setup) ||
      !empty(data.checks)
    ) {
      throw new HandoffError(
        "The agent asked a question with populated or missing change fields.",
      );
    }
    return {
      outcome: "question",
      summary,
      question: text(data.question, "question", LIMITS.text),
      evidence: list(data.evidence, "evidence", parseEvidence),
      risks: list(data.risks, "risk list", (risk) =>
        text(risk, "risk", LIMITS.text),
      ),
    };
  }
  if (
    data.outcome !== "change" ||
    !present(data.branch) ||
    !present(data.commit_message)
  ) {
    throw new HandoffError(
      "The agent's result does not propose a branch and commit message.",
    );
  }
  if (data.question !== null)
    throw new HandoffError(
      "The agent proposed a change with a blocking question.",
    );
  const files = list(data.changed_files, "changed file list", (entry) => {
    const file = object(entry);
    if (
      !file ||
      typeof file.path !== "string" ||
      !validPath(file.path) ||
      !present(file.reason)
    ) {
      throw new HandoffError(
        "The agent proposed an invalid changed file path.",
      );
    }
    return {
      path: file.path,
      reason: text(file.reason, "changed file reason", LIMITS.text),
    };
  });
  if (files.length === 0)
    throw new HandoffError(
      "The agent proposed a change without any changed files.",
    );
  if (new Set(files.map((file) => file.path)).size !== files.length)
    throw new HandoffError("The agent listed a changed file more than once.");

  const changeType = data.change_type;
  if (
    typeof changeType !== "string" ||
    !(CHANGE_TYPES as readonly string[]).includes(changeType)
  )
    invalid("change type");
  const setup = list(data.setup, "setup command", (entry) =>
    parseCommand(entry, "setup command"),
  );
  const checks = list(data.checks, "proposed check", parseCheck);
  if (checks.length === 0)
    throw new HandoffError(
      "The agent proposed a change without checks for the factory to run.",
    );
  const evidence = list(data.evidence, "evidence", parseEvidence);
  if (evidence.length === 0)
    throw new HandoffError(
      "The agent proposed a change without evidence of exercising it.",
    );
  const risks = list(data.risks, "risk list", (risk) =>
    text(risk, "risk", LIMITS.text),
  );
  const pr = object(data.pull_request);
  if (!pr)
    throw new HandoffError(
      "The agent proposed a change without pull request content.",
    );
  const pullRequest = {
    title: text(pr.title, "pull request title", LIMITS.line, true),
    body: text(pr.body, "pull request body", LIMITS.body),
  };

  let regression: Regression | null = null;
  if (data.regression !== null) {
    const test = object(data.regression);
    if (!test) invalid("regression test");
    const testFiles = list(
      test.test_files,
      "regression test file list",
      (path) => {
        if (
          typeof path !== "string" ||
          !files.some((file) => file.path === path)
        ) {
          throw new HandoffError(
            "The regression test files must be listed as changed files.",
          );
        }
        return path;
      },
    );
    if (testFiles.length === 0 || new Set(testFiles).size !== testFiles.length)
      invalid("regression test file list");
    regression = {
      test: text(test.test, "regression test identity", LIMITS.line, true),
      command: text(
        test.command,
        "regression test command",
        LIMITS.command,
        true,
      ),
      testFiles,
      expectedFailure: text(
        test.expected_failure,
        "expected failure",
        LIMITS.text,
      ),
      testMarker: text(test.test_marker, "test marker", LIMITS.line, true),
      failureMarker: text(
        test.failure_marker,
        "failure marker",
        LIMITS.line,
        true,
      ),
    };
  }
  if (changeType === "bug_fix") {
    if (!regression)
      throw new HandoffError(
        "The agent proposed a bug fix without a regression test and expected failure.",
      );
    if (regression.testFiles.length === files.length)
      throw new HandoffError(
        "The agent proposed a bug fix that changes only tests.",
      );
  }
  return {
    outcome: "change",
    summary,
    changeType: changeType as ChangeType,
    branch: text(data.branch, "branch", LIMITS.line, true),
    commitMessage: text(data.commit_message, "commit message", LIMITS.text),
    files,
    setup,
    checks,
    regression,
    evidence,
    selfReview: text(data.self_review, "self-review", LIMITS.text),
    risks,
    pullRequest,
  };
}

function git(
  cwd: string,
  args: string[],
  obstacle: string,
  env: Record<string, string> = {},
) {
  return factoryGit(args, obstacle, 60_000, {
    cwd,
    env: { LC_ALL: "C", ...env },
    fail: (message) => new HandoffError(message),
    classify: () => undefined,
  });
}

const nul = (output: string) => output.split("\0").filter(Boolean);

/** Every path that differs from HEAD in the workspace, including untracked files, with its status letters. */
export async function workspaceChanges(workspace: string) {
  const entries = nul(
    await git(
      workspace,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=none",
      ],
      "Cannot read the workspace changes.",
    ),
  );
  return entries.map((entry) => ({
    index: entry[0]!,
    worktree: entry[1]!,
    path: entry.slice(3),
  }));
}

const describe = (paths: string[]) =>
  paths.slice(0, 5).join(", ") +
  (paths.length > 5 ? ` and ${paths.length - 5} more` : "");

/**
 * Compares the proposed files with the workspace before any Git write. The workspace must still
 * be at `head`: detached at the base for a new candidate, or on the candidate branch for a revision.
 */
async function checkProposal(
  run: ReadyRun,
  files: ChangedFile[],
  head: { commit: string; branch: string | null },
) {
  const workspace = run.workspace.path;
  const commit = (
    await git(
      workspace,
      ["rev-parse", "--verify", "HEAD"],
      "Cannot read the workspace HEAD.",
    )
  ).trim();
  const symbolic = (
    await git(
      workspace,
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      "Cannot inspect the workspace branch.",
    )
  ).trim();
  if (
    commit !== head.commit ||
    symbolic !== (head.branch ? `refs/heads/${head.branch}` : "HEAD")
  ) {
    throw new HandoffError(
      `The workspace HEAD moved away from the recorded ${head.branch ? "candidate" : "base"} commit. Inspect it before retrying.`,
    );
  }
  const changes = await workspaceChanges(workspace);
  if (changes.some((change) => change.index !== " " && change.index !== "?")) {
    throw new HandoffError(
      "The workspace index changed outside the factory. Inspect it before retrying.",
    );
  }
  const actual = new Set(changes.map((change) => change.path));
  const proposed = new Set(files.map((file) => file.path));
  const unexplained = [...actual].filter((path) => !proposed.has(path)).sort();
  const missing = [...proposed].filter((path) => !actual.has(path)).sort();
  if (unexplained.length > 0)
    throw new HandoffError(
      `The workspace has changes the agent did not explain: ${describe(unexplained)}. Nothing was committed.`,
    );
  if (missing.length > 0)
    throw new HandoffError(
      `The agent listed files that did not change: ${describe(missing)}. Nothing was committed.`,
    );
}

async function executable(path: string) {
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/**
 * Runs the repository's pre-commit and commit-msg hooks under the execution policy, as Git would
 * before committing. Returns the message after any hook edits.
 */
async function runHooks(
  run: ReadyRun,
  policy: ExecutionPolicy,
  message: string,
) {
  const workspace = run.workspace.path;
  // Resolve the repository's own hooks directory, honouring core.hooksPath; factory Git
  // commands otherwise disable hooks.
  const [common, hooks] = (
    await runCommand(
      [
        "git",
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-path",
        "hooks",
      ],
      "Cannot locate the repository hooks.",
      30_000,
      {
        cwd: workspace,
        localOnly: true,
        env: { LC_ALL: "C" },
        fail: (message) => new HandoffError(message),
        classify: () => undefined,
      },
    )
  )
    .trimEnd()
    .split("\n");
  if (!common || !hooks)
    throw new HandoffError("Cannot locate the repository hooks.");
  const messageFile = join(policy.tmp, "COMMIT_EDITMSG");
  // This directory is writable by the agent. Create exclusively and never
  // reopen by name, even after a hook reports success.
  const file = await open(messageFile, "wx+", 0o600).catch(() => {
    throw new HandoffError(
      "Cannot safely create the hook message. Nothing was committed.",
    );
  });
  const copies: string[] = [];
  try {
    await file.writeFile(message);
    const original = await file.stat();
    for (const [name, args] of [
      ["pre-commit", []],
      ["commit-msg", [messageFile]],
    ] as const) {
      let hook = join(hooks, name);
      if (!(await executable(hook))) continue;
      // Default hooks live in private Git metadata. Copy only the regular
      // executable into the factory-owned view, never a link or its target.
      if (hooks === join(common, "hooks")) {
        if ((await realpath(hook)) !== hook || !(await lstat(hook)).isFile()) {
          throw new HandoffError(
            "The installed Git hook must be a regular file.",
          );
        }
        const copy = join(policy.gitView, name);
        await copyFile(hook, copy, constants.COPYFILE_EXCL);
        copies.push(copy);
        hook = copy;
      }
      const outcome = await runRestricted(policy, [hook, ...args], {
        timeoutMs: 5 * 60_000,
        env: { GIT_EDITOR: ":" },
      });
      if (outcome.timedOut)
        throw new HandoffError(
          `The repository's ${name} hook timed out. Nothing was committed.`,
        );
      if (outcome.status !== 0)
        throw new HandoffError(
          `The repository's ${name} hook rejected the commit (exit ${outcome.status ?? outcome.signal}). Nothing was committed.`,
        );
      const current = await lstat(messageFile).catch(() => null);
      if (
        !current?.isFile() ||
        original.dev !== current.dev ||
        original.ino !== current.ino ||
        current.nlink !== 1
      ) {
        throw new HandoffError(
          "A hook replaced the commit message file. Nothing was committed.",
        );
      }
    }
    const { size } = await file.stat();
    if (size > 1024 * 1024)
      throw new HandoffError("The commit message exceeds 1 MiB.");
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, 0);
    if (bytesRead !== size)
      throw new HandoffError("The commit message changed while being read.");
    return buffer.toString("utf8");
  } finally {
    await file.close();
    await rm(messageFile, { force: true });
    // A later commit on the same policy, such as a revision, copies the hook again.
    for (const copy of copies) await rm(copy, { force: true });
  }
}

export type CommitOptions = {
  home?: string;
  now?: () => Date;
  deadline?: Date;
};

function deadlineCheck(options: CommitOptions, now: () => Date) {
  return () => {
    checkpoint();
    if (options.deadline && now() >= options.deadline)
      throw new RunStopped(
        "deadline",
        "The run's deadline passed. Nothing was committed.",
      );
  };
}

/**
 * Stages exactly `files` on the run's branch, runs the repository's hooks under the policy and
 * commits on top of `parent`. Returns the new commit after checking its parent and files.
 */
async function stageAndCommit(
  run: ReadyRun,
  policy: ExecutionPolicy,
  directory: string,
  proposal: Revision,
  parent: string,
  checkDeadline: () => void,
  setStep: (step: string) => void,
) {
  const workspace = run.workspace.path;
  const files = proposal.files.map((file) => file.path).sort();

  const pathspec = join(directory, "pathspec");
  await writeFile(pathspec, files.join("\0"), { mode: 0o600 });
  try {
    await git(
      workspace,
      [
        "add",
        "--all",
        `--pathspec-from-file=${pathspec}`,
        "--pathspec-file-nul",
      ],
      "Cannot stage the proposed files.",
      { GIT_LITERAL_PATHSPECS: "1" },
    );
  } finally {
    await rm(pathspec, { force: true });
  }
  const staged = nul(
    await git(
      workspace,
      ["diff", "--cached", "--name-only", "-z", "--no-renames"],
      "Cannot read the staged files.",
    ),
  ).sort();
  if (staged.join("\0") !== files.join("\0"))
    throw new HandoffError(
      "The staged files differ from the proposal. Nothing was committed.",
    );

  if (proposal.expectedCandidateFiles) {
    // Compare the staged tree, including modes and re-added files, before hooks or a commit.
    const tree = (
      await git(
        workspace,
        ["write-tree"],
        "Cannot inspect the staged revision.",
      )
    ).trim();
    const actual = await candidateFiles(workspace, run.base.commit, tree);
    if (
      actual.join("\0") !==
      [...proposal.expectedCandidateFiles].sort().join("\0")
    ) {
      throw new HandoffError(
        "The corrected change against the base differs from the agent's file list. Nothing was committed.",
      );
    }
  }

  setStep("running the repository's commit hooks");
  await prepareHookView(run, policy.gitView, parent);
  const message = await runHooks(run, policy, proposal.commitMessage);

  setStep("creating the commit");
  const messageFile = join(directory, "commit-message");
  await writeFile(messageFile, message, { mode: 0o600 });
  try {
    checkDeadline();
    await git(
      workspace,
      [
        "commit",
        "--no-verify",
        "--quiet",
        "--cleanup=strip",
        "-F",
        messageFile,
      ],
      "Cannot create the commit. Check your Git identity and signing configuration.",
    );
  } finally {
    await rm(messageFile, { force: true });
  }
  const commit = (
    await git(
      workspace,
      ["rev-parse", "--verify", "HEAD"],
      "Cannot read the new commit.",
    )
  ).trim();
  const actualParent = (
    await git(
      workspace,
      ["rev-parse", "--verify", "HEAD^"],
      "Cannot read the new commit's parent.",
    )
  ).trim();
  const committed = nul(
    await git(
      workspace,
      [
        "diff-tree",
        "-r",
        "--no-commit-id",
        "--name-only",
        "-z",
        "--no-renames",
        "HEAD",
      ],
      "Cannot inspect the new commit.",
    ),
  ).sort();
  if (actualParent !== parent || committed.join("\0") !== files.join("\0"))
    throw new HandoffError("The new commit does not match the proposal.");
  if ((await workspaceChanges(workspace)).length > 0)
    throw new HandoffError(
      "The workspace changed while the factory was committing.",
    );
  return commit;
}

/** Every file that differs between the base and a candidate commit. */
export async function candidateFiles(
  workspace: string,
  base: string,
  commit: string,
) {
  return nul(
    await git(
      workspace,
      ["diff", "--name-only", "-z", "--no-renames", base, commit, "--"],
      "Cannot read the candidate's changes.",
    ),
  ).sort();
}

/** A failure after a Git write marks the run failed and keeps the work. */
async function recordFailure(
  home: string,
  runId: string,
  step: string,
  error: unknown,
  now: () => Date,
): Promise<never> {
  const known =
    error instanceof HandoffError ||
    error instanceof WorkspaceError ||
    error instanceof RunStopped;
  const failure = stepFailure(
    step,
    error,
    known ? error.message : "The handoff failed unexpectedly.",
  );
  const latest = await loadRun(runId, { home }).catch(() => null);
  if (latest)
    await saveRun(
      home,
      { ...latest, state: "failed", failure } as RunRecord,
      now,
    ).catch(() => undefined);
  throw known ? error : new HandoffError(failure.reason);
}

/**
 * Turns an accepted proposal into a local commit on a new branch and records the branch and
 * commit ID with the run. Nothing is overwritten and the workspace keeps its edits. A proposal
 * rejected before the branch exists (unexplained or missing files, an invalid or colliding
 * branch) leaves the run ready for a corrected proposal. A failure after that, such as a hook
 * rejecting the commit, marks the run failed.
 */
export async function commitHandoff(
  runId: string,
  handoff: Proposal | QuestionHandoff,
  policy: ExecutionPolicy,
  options: CommitOptions = {},
) {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const { directory } = runPaths(home, runId);
  if (handoff.outcome !== "change")
    throw new HandoffError(
      "The agent asked a question instead of proposing a change.",
    );
  const loaded = await loadRun(runId, { home });
  if (loaded.state !== "ready" || loaded.workspace.branch !== null)
    throw new HandoffError(
      `Run ${runId} cannot take a commit in its current state.`,
    );
  if (loaded.workspace.path !== policy.workspace)
    throw new HandoffError(
      "The execution policy belongs to another workspace.",
    );
  const checkDeadline = deadlineCheck(options, now);
  await checkProposal(loaded, handoff.files, {
    commit: loaded.base.commit,
    branch: null,
  });
  checkDeadline();
  const run = await selectBranch(runId, handoff.branch, options);

  let step = "staging the proposed files";
  try {
    const commit = await stageAndCommit(
      run,
      policy,
      directory,
      handoff,
      run.base.commit,
      checkDeadline,
      (next) => {
        step = next;
      },
    );
    const latest = (await loadRun(runId, { home })) as ReadyRun;
    const files = handoff.files.map((file) => file.path).sort();
    checkpoint();
    return await saveRun<ReadyRun>(
      home,
      {
        ...latest,
        candidate: { branch: handoff.branch, commit, files },
        verification: null,
        lastCompletedStep: "committed candidate",
      },
      now,
    );
  } catch (error) {
    return recordFailure(home, runId, step, error, now);
  }
}

/** Follow-up edits to a committed candidate, for example a correction after a failed check. */
export type Revision = {
  commitMessage: string;
  files: ChangedFile[];
  /** A correction describes the entire change against the base, including any restorations. */
  expectedCandidateFiles?: string[];
};

/**
 * Commits further workspace edits on top of the candidate, on the same branch, under the same
 * checks and hooks as the first commit. The new commit becomes the candidate and any earlier
 * verification is discarded: evidence applies only to the exact commit it was observed on.
 */
export async function commitRevision(
  runId: string,
  revision: Revision,
  policy: ExecutionPolicy,
  options: CommitOptions = {},
) {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const { directory } = runPaths(home, runId);
  const loaded = await loadRun(runId, { home });
  const { candidate } = loaded;
  if (
    loaded.state !== "ready" ||
    !candidate ||
    loaded.workspace.branch !== candidate.branch
  ) {
    throw new HandoffError(
      `Run ${runId} has no committed candidate to revise.`,
    );
  }
  if (loaded.workspace.path !== policy.workspace)
    throw new HandoffError(
      "The execution policy belongs to another workspace.",
    );
  if (revision.files.length === 0)
    throw new HandoffError("The revision lists no changed files.");
  for (const file of revision.files) {
    if (!validPath(file.path))
      throw new HandoffError(
        "The revision lists an invalid changed file path.",
      );
  }
  const checkDeadline = deadlineCheck(options, now);
  await checkProposal(loaded, revision.files, {
    commit: candidate.commit,
    branch: candidate.branch,
  });
  checkDeadline();
  // The previous evidence no longer describes the code about to be committed.
  let run = await saveRun<ReadyRun>(
    home,
    {
      ...loaded,
      verification: null,
      lastCompletedStep: "discarded verification for a revision",
    },
    now,
  );

  let step = "staging the revised files";
  try {
    const commit = await stageAndCommit(
      run,
      policy,
      directory,
      revision,
      candidate.commit,
      checkDeadline,
      (next) => {
        step = next;
      },
    );
    run = (await loadRun(runId, { home })) as ReadyRun;
    const files = await candidateFiles(
      run.workspace.path,
      run.base.commit,
      commit,
    );
    checkpoint();
    return await saveRun<ReadyRun>(
      home,
      {
        ...run,
        candidate: { branch: candidate.branch, commit, files },
        verification: null,
        lastCompletedStep: "committed revision",
      },
      now,
    );
  } catch (error) {
    return recordFailure(home, runId, step, error, now);
  }
}
