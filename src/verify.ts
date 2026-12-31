// Independent verification of the committed candidate. The agent designed the checks and the
// regression test and explained the expected failure. The factory runs them itself, under the
// execution policy, in clean copies built from commit objects, and decides from what it observes
// whether the exact candidate commit may be published. The agent's account is recorded apart
// from those observations and cannot change the outcome.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  commandViolation,
  printsMarker,
  runsTests,
} from "./verification-commands.ts";
import {
  BASE_REASONS,
  CANDIDATE_REASONS,
  captureOutput,
  classifyBase,
  classifyCandidate,
  classifyCheck,
  compareFailure,
  comparisonText,
  genericMarker,
  observeTests,
  type CheckResult,
  type Comparison,
  type Signs,
  type TestResult,
} from "./verification-evidence.ts";
import { factoryGit } from "./factory-git.ts";
import {
  preparePolicy,
  runRestricted,
  type ExecutionPolicy,
  type PolicyOptions,
} from "./execution-policy.ts";
import {
  candidateFiles,
  type ChangeHandoff,
  type Check,
  type SetupCommand,
} from "./handoff.ts";
import { confirmBun } from "./bun-probe.ts";
import { confirmIsolation } from "./isolation-probes.ts";
import { printable, printableLine } from "./printable.ts";
import type { Progress } from "./progress.ts";
import {
  canonical,
  factoryHome,
  loadRun,
  runPaths,
  saveRun,
  verificationFile,
  WorkspaceError,
  type ReadyRun,
  type RunRecord,
} from "./run-store.ts";

/** Verification could not be carried out, as opposed to a candidate that failed it. */
export class VerificationError extends Error {}

/** The original code with only the test changes, the candidate, and the plain original code. */
export type CopyLabel = "base-with-tests" | "candidate" | "base";

const COPY_NAMES: Record<CopyLabel, string> = {
  "base-with-tests": "Original code with the test changes",
  candidate: "Candidate",
  base: "Original code",
};

/** One command the factory ran in a clean copy, as observed. */
export type Execution = {
  copy: CopyLabel;
  step: "setup" | "regression" | "check";
  command: string;
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** The end of stdout and stderr, with control characters and private paths replaced. */
  output: string;
};

export type CopyRecord = {
  label: CopyLabel;
  /** The commit the copy was built from, and the tree it held: the commit's, or with the test changes applied. */
  commit: string;
  tree: string;
  /** Files taken from the candidate, for the original code with the test changes. */
  testFiles: string[];
  setup: Execution[];
  setupPassed: boolean;
  /** A command that changed committed files in the copy. Nothing ran after it there. */
  modified: { command: string; files: string[] } | null;
};

export type TestRun = {
  result: TestResult;
  signs: Signs | null;
  execution: Execution | null;
};

export type RegressionRecord = {
  test: string;
  command: string;
  testFiles: string[];
  testMarker: string;
  failureMarker: string;
  base: TestRun;
  candidate: TestRun;
};

export type CheckRecord = Check & {
  result: CheckResult;
  execution: Execution | null;
  comparison: Comparison | null;
  baseExecution: Execution | null;
};

const VERIFICATION_SCHEMA = 1;

export type Verification = {
  schema: typeof VERIFICATION_SCHEMA;
  runId: string;
  attempt: number;
  startedAt: string;
  finishedAt: string;
  base: string;
  candidate: string;
  branch: string;
  files: string[];
  outcome: "verified" | "rejected";
  /** Factory-written reasons the candidate is not eligible. Empty when verified. */
  reasons: string[];
  rejectedCommands: { command: string; reason: string }[];
  setup: SetupCommand[];
  copies: CopyRecord[];
  regression: RegressionRecord | null;
  checks: CheckRecord[];
  /** The agent's own account, kept apart from the factory's observations. */
  agent: {
    summary: string;
    expectedFailure: string | null;
    evidence: { command: string; observed: string }[];
    selfReview: string;
    risks: string[];
  };
};

export type VerifyOptions = {
  home?: string;
  now?: () => Date;
  /** The run's deadline. Verification stops at it and rejects the candidate. */
  deadline?: Date;
  progress?: Progress;
  /** Where to find Codex and the caller's toolchains. */
  policy?: Omit<PolicyOptions, "home">;
  /** Limit for one command, within the deadline. */
  commandTimeoutMs?: number;
};

const COMMAND_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_TAIL = 4_000;

// Clean copies

function git(
  cwd: string,
  args: string[],
  obstacle: string,
  env: Record<string, string> = {},
) {
  return factoryGit(args, obstacle, 120_000, {
    cwd,
    env: { LC_ALL: "C", ...env },
    fail: (message) => new VerificationError(message),
    classify: () => undefined,
  });
}

const nul = (output: string) => output.split("\0").filter(Boolean);

type Context = {
  run: ReadyRun;
  home: string;
  attempt: number;
  now: () => Date;
  deadline: Date | undefined;
  progress: Progress | undefined;
  policyOptions: Omit<PolicyOptions, "home">;
  commandTimeoutMs: number;
  gitDir: string;
  /** The shared object store, read through an alternate so copies never write to it. */
  objects: string;
  /** Paths whose text is replaced in recorded output. */
  replacements: [string, string][];
  deadlinePassed: boolean;
};

/**
 * Git settings for one copy. A temporary index and object directory, outside the sandbox's
 * reach, keep the run's own index and the shared Git metadata unchanged. GIT_DIR and
 * GIT_WORK_TREE keep the subcommand first, so factory Git applies its filter guards.
 */
function copyEnvironment(ctx: Context, directory: string, path: string) {
  return {
    GIT_DIR: ctx.gitDir,
    GIT_WORK_TREE: path,
    GIT_INDEX_FILE: join(directory, "index"),
    GIT_LITERAL_PATHSPECS: "1",
    GIT_OBJECT_DIRECTORY: join(directory, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: ctx.objects,
  };
}

/**
 * Builds a copy from commit objects alone, never from a working tree: the commit's tree, plus
 * the candidate's versions of `testFiles` for the original code with the test changes.
 */
async function buildCopy(
  label: CopyLabel,
  path: string,
  env: Record<string, string>,
  commit: string,
  testFiles: string[],
  candidate: string,
) {
  const obstacle = `Cannot build the clean copy of the ${COPY_NAMES[label].toLowerCase()}.`;
  await git(path, ["read-tree", commit], obstacle, env);
  if (testFiles.length > 0) {
    const entries = new Map<string, string>();
    for (const entry of nul(
      await git(
        path,
        ["ls-tree", "-r", "-z", "--full-tree", candidate, "--", ...testFiles],
        obstacle,
        env,
      ),
    )) {
      const match = /^(\d{6}) blob ([0-9a-f]+)\t(.*)$/s.exec(entry);
      if (match) entries.set(match[3]!, `${match[1]},${match[2]},${match[3]}`);
    }
    const added = testFiles.filter((file) => entries.has(file));
    const removed = testFiles.filter((file) => !entries.has(file));
    if (added.length > 0)
      await git(
        path,
        [
          "update-index",
          "--add",
          ...added.flatMap((file) => ["--cacheinfo", entries.get(file)!]),
        ],
        obstacle,
        env,
      );
    if (removed.length > 0)
      await git(
        path,
        ["update-index", "--force-remove", "--", ...removed],
        obstacle,
        env,
      );
  }
  await git(path, ["checkout-index", "--all", "--force"], obstacle, env);
  return (await git(path, ["write-tree"], obstacle, env)).trim();
}

/** Milliseconds left before the deadline, capped per command; null once it has passed. */
function commandTimeout(ctx: Context) {
  const remaining = ctx.deadline
    ? ctx.deadline.getTime() - ctx.now().getTime()
    : Infinity;
  if (!(remaining > 0)) {
    ctx.deadlinePassed = true;
    return null;
  }
  return Math.min(remaining, ctx.commandTimeoutMs);
}

function redact(text: string, replacements: [string, string][]) {
  for (const [from, to] of replacements) text = text.split(from).join(to);
  return printable(text);
}

function sanitize(
  ctx: Context,
  policy: ExecutionPolicy,
  stdout: string,
  stderr: string,
  truncated: boolean,
) {
  const combined = stderr.trim()
    ? `${stdout}${stdout.endsWith("\n") || !stdout ? "" : "\n"}[stderr]\n${stderr}`
    : stdout;
  const replacements: [string, string][] = [
    [policy.workspace, "<copy>"],
    [policy.home, "<private-home>"],
    [policy.tmp, "<private-tmp>"],
    ...ctx.replacements,
  ];
  const text = redact(combined, replacements);
  return truncated || text.length > OUTPUT_TAIL
    ? `…${text.slice(-OUTPUT_TAIL)}`
    : text;
}

async function execute(
  ctx: Context,
  policy: ExecutionPolicy,
  copy: CopyLabel,
  step: Execution["step"],
  command: string,
  observer?: ReturnType<typeof observeTests>,
): Promise<Execution | null> {
  const timeoutMs = commandTimeout(ctx);
  if (timeoutMs === null) return null;
  const started = ctx.now();
  const capture = captureOutput(observer);
  const outcome = await runRestricted(policy, ["/bin/sh", "-c", command], {
    timeoutMs,
    readOutput: capture.read,
  });
  // The deadline may pass during a command that was cut short by it.
  if (outcome.timedOut && ctx.deadline && ctx.now() >= ctx.deadline)
    ctx.deadlinePassed = true;
  return {
    copy,
    step,
    command: redact(command, ctx.replacements),
    status: outcome.status,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    durationMs: Math.max(0, ctx.now().getTime() - started.getTime()),
    output: sanitize(
      ctx,
      policy,
      outcome.stdout,
      outcome.stderr,
      capture.truncated,
    ),
  };
}

const passed = (execution: Execution) =>
  execution.status === 0 && !execution.timedOut;

/** Committed files a command changed or deleted in the copy. Untracked output, such as dependencies, is fine. */
async function modifiedFiles(path: string, env: Record<string, string>) {
  const entries = nul(
    await git(
      path,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=no",
        "--no-renames",
        "--ignore-submodules=none",
      ],
      "Cannot check the clean copy for changes.",
      env,
    ),
  );
  return entries
    .filter((entry) => entry[1] !== " ")
    .map((entry) => entry.slice(3))
    .sort();
}

/** Runs commands in a copy until one changes its committed files. */
type Guard = (execution: Execution) => Promise<boolean>;
/**
 * Creates a clean copy, confirms the restrictions hold for it, runs the setup commands and hands
 * the copy to `work` if setup passed. The copy and its private directories are removed afterwards.
 */
async function withCopy(
  ctx: Context,
  label: CopyLabel,
  commit: string,
  testFiles: string[],
  setup: SetupCommand[],
  work: (policy: ExecutionPolicy, unchanged: Guard) => Promise<void>,
): Promise<CopyRecord | null> {
  // Building a copy after the deadline would only delay the stop.
  if (commandTimeout(ctx) === null) return null;
  const name = COPY_NAMES[label];
  ctx.progress?.step(`${name}: preparing a clean copy`);
  const directory = join(
    runPaths(ctx.home, ctx.run.runId).directory,
    "verification",
    `${ctx.attempt}-${label}`,
  );
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "repository");
  await mkdir(path, { mode: 0o700 });
  await mkdir(join(directory, "objects"), { mode: 0o700 });
  try {
    const env = copyEnvironment(ctx, directory, path);
    const tree = await buildCopy(
      label,
      path,
      env,
      commit,
      testFiles,
      ctx.run.candidate!.commit,
    );
    const record: CopyRecord = {
      label,
      commit,
      tree,
      testFiles,
      setup: [],
      setupPassed: false,
      modified: null,
    };
    const policy = await preparePolicy(ctx.run, {
      ...ctx.policyOptions,
      home: ctx.home,
      copy: { path, directory, head: commit },
    });
    await confirmIsolation(policy, ctx.run, { home: ctx.home });
    await confirmBun(policy);
    // Every observation must describe the copy as built, so commands may not rewrite committed files.
    const unchanged: Guard = async (execution) => {
      const files = await modifiedFiles(path, env);
      if (files.length === 0) return true;
      record.modified = { command: execution.command, files };
      ctx.progress?.step(
        `${name}: a command changed committed files; nothing more runs in this copy`,
      );
      return false;
    };
    for (const [index, command] of setup.entries()) {
      ctx.progress?.step(`${name}: setup ${index + 1} of ${setup.length}`);
      const execution = await execute(
        ctx,
        policy,
        label,
        "setup",
        command.command,
      );
      if (!execution) return record;
      record.setup.push(execution);
      if (!passed(execution)) {
        ctx.progress?.step(
          `${name}: setup ${index + 1} of ${setup.length} ${execution.timedOut ? "timed out" : `exited with status ${execution.status ?? execution.signal}`}`,
        );
        return record;
      }
      if (!(await unchanged(execution))) return record;
    }
    record.setupPassed = true;
    await work(policy, unchanged);
    return record;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Verification

async function nextAttempt(home: string, runId: string) {
  const directory = join(runPaths(home, runId).directory, "verification");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const attempts = (await readdir(directory))
    .map((name) => /^(\d+)\.json$/.exec(name)?.[1])
    .filter(Boolean)
    .map(Number);
  return Math.max(0, ...attempts) + 1;
}

const quote = (command: string) => `\`${printableLine(command)}\``;
const status = (execution: Execution) =>
  execution.timedOut
    ? "timed out"
    : execution.signal
      ? `stopped by signal ${execution.signal}`
      : `exit ${execution.status}`;

/**
 * Checks the candidate commit itself before anything runs: the branch still points at it, it
 * descends from the recorded base, and its files match what the agent described.
 */
async function inspect(run: ReadyRun) {
  const candidate = run.candidate!;
  const workspace = run.workspace.path;
  const head = await git(
    workspace,
    [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/heads/${candidate.branch}^{commit}`,
    ],
    "Cannot read the candidate branch.",
  ).catch(() => "");
  if (head.trim() !== candidate.commit)
    throw new VerificationError(
      `Branch ${candidate.branch} no longer points at the recorded candidate commit. Inspect it before retrying.`,
    );
  await git(
    workspace,
    ["merge-base", "--is-ancestor", run.base.commit, candidate.commit],
    "",
  ).catch(() => {
    throw new VerificationError(
      "The candidate commit does not descend from the recorded base commit.",
    );
  });
  const files = await candidateFiles(
    workspace,
    run.base.commit,
    candidate.commit,
  );
  if (files.join("\0") !== [...candidate.files].sort().join("\0"))
    throw new VerificationError(
      "The candidate commit's files differ from the run record.",
    );
  return files;
}

/** Checks the agent's plan against the commit and the policy. Problems found here block verification. */
async function plan(
  run: ReadyRun,
  handoff: ChangeHandoff,
  files: string[],
  home: string,
) {
  const reasons: string[] = [];
  const described = handoff.files.map((file) => file.path).sort();
  if (described.join("\0") !== files.join("\0"))
    reasons.push(
      "The agent's list of changed files does not match the candidate commit.",
    );

  const regression = handoff.regression;
  if (regression) {
    const outside = regression.testFiles.filter(
      (file) => !files.includes(file),
    );
    if (outside.length > 0)
      reasons.push(
        `The test-only changes cannot be isolated: ${outside.map(printableLine).join(", ")} ${outside.length === 1 ? "is" : "are"} not changed by the candidate commit.`,
      );
    else if (regression.testFiles.length === files.length)
      reasons.push(
        "The test-only changes cannot be isolated: they are the whole change, so the candidate fixes nothing outside its tests.",
      );
    else {
      // A runner may echo a failing test's source. Text the test itself contains proves nothing
      // about what the original code printed.
      for (const file of regression.testFiles) {
        const content = await git(
          run.workspace.path,
          ["cat-file", "blob", `${run.candidate!.commit}:${file}`],
          "Cannot read a test file.",
        ).catch(() => "");
        if (content.includes(regression.failureMarker)) {
          reasons.push(
            `The expected failure text appears in the test file ${printableLine(file)}, so seeing it in the output would not show the defect.`,
          );
          break;
        }
      }
    }
    if (genericMarker(regression.failureMarker)) {
      reasons.push(
        `The expected failure text ${quote(regression.failureMarker)} is what a test runner prints for any failure, so it cannot show this defect.`,
      );
    }
    if (regression.testMarker === regression.failureMarker)
      reasons.push(
        "The regression test's marker and failure text are identical, so a pass and a failure cannot be told apart.",
      );
    // Markers must come from the test runner. A command that prints them itself proves nothing.
    if (regression.command.includes(regression.failureMarker))
      reasons.push(
        "The regression command contains the expected failure text, so it could print it without the defect.",
      );
    if (printsMarker(regression.command, regression.testMarker)) {
      reasons.push(
        "The regression command prints its own test marker, so the marker cannot show that the test ran.",
      );
    }
  } else if (handoff.changeType === "bug_fix") {
    reasons.push(
      "The bug fix has no regression test with an expected failure.",
    );
  }
  if (!handoff.checks.some((check) => check.kind === "repository"))
    reasons.push(
      "The agent proposed none of the repository's own checks, so required evidence is missing.",
    );
  if (
    !regression &&
    !handoff.checks.some((check) => check.kind === "acceptance")
  ) {
    reasons.push(
      "The agent proposed no check of the acceptance criteria, so required evidence is missing.",
    );
  }

  for (const check of handoff.checks) {
    if (check.kind !== "acceptance") continue;
    if (!check.testMarker && runsTests(check.command))
      reasons.push("A test-based acceptance check needs a test marker.");
    if (check.testMarker && printsMarker(check.command, check.testMarker))
      reasons.push("An acceptance command prints its own test marker.");
  }
  const protectedPaths = [run.workspace.path, run.checkout, home];
  const rejectedCommands: { command: string; reason: string }[] = [];
  const commands = [
    ...handoff.setup.map((entry) => entry.command),
    ...handoff.checks.map((check) => check.command),
    ...(regression ? [regression.command] : []),
  ];
  for (const command of new Set(commands)) {
    const reason = commandViolation(command, protectedPaths);
    if (reason) {
      rejectedCommands.push({ command, reason });
      reasons.push(
        `The proposed command ${quote(command)} ${reason}. Nothing was run.`,
      );
    }
  }
  return { reasons, rejectedCommands };
}

function judge(
  ctx: Context,
  regression: RegressionRecord | null,
  checks: CheckRecord[],
  copies: CopyRecord[],
) {
  const reasons: string[] = [];
  for (const copy of copies) {
    const failed = copy.setup.find((execution) => !passed(execution));
    if (failed)
      reasons.push(
        `Setup failed in the clean copy of the ${COPY_NAMES[copy.label].toLowerCase()}: ${quote(failed.command)} (${status(failed)}).`,
      );
    if (copy.modified) {
      const files = copy.modified.files.map(printableLine);
      reasons.push(
        `${quote(copy.modified.command)} changed committed files in the clean copy of the ${COPY_NAMES[copy.label].toLowerCase()}` +
          ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}), so later results would not describe the commit.`,
      );
    }
  }
  if (regression) {
    const name = `The regression test ${printableLine(regression.test)}`;
    if (regression.base.result !== "reproduced")
      reasons.push(
        `${name} ${BASE_REASONS[regression.base.result] ?? "did not reproduce the defect"}.`,
      );
    if (regression.candidate.result !== "passed")
      reasons.push(
        `${name} ${CANDIDATE_REASONS[regression.candidate.result] ?? "did not pass"}${regression.candidate.execution && regression.candidate.result === "failed" ? ` (${status(regression.candidate.execution)})` : ""}.`,
      );
  }
  for (const check of checks) {
    if (check.result === "passed") continue;
    if (check.result === "not-attempted") {
      reasons.push(`The check ${quote(check.command)} could not run.`);
      continue;
    }
    if (check.result === "inconclusive") {
      reasons.push(
        `The acceptance check ${quote(check.command)} gave no confirmed passing test on the candidate.`,
      );
      continue;
    }
    const comparison = check.comparison
      ? " " + comparisonText[check.comparison]
      : "";
    reasons.push(
      `The check ${quote(check.command)} failed on the candidate (${status(check.execution!)}).${comparison}`,
    );
  }
  if (ctx.deadlinePassed)
    reasons.unshift("The run's deadline passed during verification.");
  return reasons;
}

/**
 * Verifies the run's candidate commit. Returns the recorded verification, which passes only if
 * every required observation was made: a bug fix's test fails as expected on the original code
 * with only the test changes and passes on the candidate, and every proposed check passes on the
 * candidate. Anything else, including a skipped test, a setup error or an ambiguous result,
 * rejects the candidate. A VerificationError means verification itself could not proceed.
 */
export async function verifyCandidate(
  runId: string,
  handoff: ChangeHandoff,
  options: VerifyOptions = {},
): Promise<Verification> {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const loaded = await loadRun(runId, { home });
  if (
    loaded.state !== "ready" ||
    !loaded.candidate ||
    loaded.workspace.branch !== loaded.candidate.branch
  ) {
    throw new VerificationError(
      `Run ${runId} has no committed candidate to verify.`,
    );
  }
  const run = loaded;
  const candidate = run.candidate!;
  const startedAt = now().toISOString();
  const progress = options.progress;
  progress?.step("Inspecting the candidate commit and the proposed commands");
  const files = await inspect(run);
  const [gitDir, objects] = (
    await git(
      run.workspace.path,
      [
        "rev-parse",
        "--path-format=absolute",
        "--absolute-git-dir",
        "--git-path",
        "objects",
      ],
      "Cannot locate the run's Git directory.",
    )
  )
    .trim()
    .split("\n");
  if (!gitDir || !objects)
    throw new VerificationError("Cannot locate the run's Git directory.");
  const ctx: Context = {
    run,
    home,
    attempt: await nextAttempt(home, runId),
    now,
    deadline: options.deadline,
    progress,
    policyOptions: options.policy ?? {},
    commandTimeoutMs: options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
    gitDir,
    objects,
    replacements: [
      [run.workspace.path, "<workspace>"],
      [run.checkout, "<checkout>"],
      [home, "<factory>"],
      [homedir(), "~"],
    ],
    deadlinePassed: false,
  };
  const { reasons: blocking, rejectedCommands } = await plan(
    run,
    handoff,
    files,
    home,
  );

  const copies: CopyRecord[] = [];
  const spec = handoff.regression;
  const notAttempted: TestRun = {
    result: "not-attempted",
    signs: null,
    execution: null,
  };
  const regression: RegressionRecord | null = spec
    ? {
        test: spec.test,
        command: spec.command,
        testFiles: spec.testFiles,
        testMarker: spec.testMarker,
        failureMarker: spec.failureMarker,
        base: notAttempted,
        candidate: notAttempted,
      }
    : null;
  const checks: CheckRecord[] = handoff.checks.map((check) => ({
    ...check,
    result: "not-attempted",
    execution: null,
    comparison: null,
    baseExecution: null,
  }));

  // Anything wrong with the plan blocks every run: a rejected command must never execute.
  if (blocking.length === 0) {
    const test = async (
      policy: ExecutionPolicy,
      label: CopyLabel,
      selected: RegressionRecord,
      classify: typeof classifyBase,
      unchanged: Guard,
    ) => {
      const observer = observeTests(
        selected.testMarker,
        selected.failureMarker,
      );
      const execution = await execute(
        ctx,
        policy,
        label,
        "regression",
        selected.command,
        observer,
      );
      if (!execution) return { run: notAttempted, unchanged: true };
      const { signs } = observer;
      const result = classify(execution, signs);
      progress?.step(
        `${COPY_NAMES[label]}: the regression test ${result === "reproduced" ? "failed as expected" : result === "passed" ? "passed" : `gave ${result.replace("-", " ")}`}`,
      );
      return {
        run: { result, signs, execution },
        unchanged: await unchanged(execution),
      };
    };

    const keep = (copy: CopyRecord | null) => {
      if (copy) copies.push(copy);
    };
    // 1. The original code with only the test changes must show the defect.
    if (regression) {
      keep(
        await withCopy(
          ctx,
          "base-with-tests",
          run.base.commit,
          regression.testFiles,
          handoff.setup,
          async (policy, unchanged) => {
            regression.base = (
              await test(
                policy,
                "base-with-tests",
                regression,
                classifyBase,
                unchanged,
              )
            ).run;
          },
        ),
      );
    }
    // 2. The candidate must pass the same test and every proposed check.
    if (!ctx.deadlinePassed) {
      keep(
        await withCopy(
          ctx,
          "candidate",
          candidate.commit,
          [],
          handoff.setup,
          async (policy, unchanged) => {
            if (regression) {
              const outcome = await test(
                policy,
                "candidate",
                regression,
                classifyCandidate,
                unchanged,
              );
              regression.candidate = outcome.run;
              if (!outcome.unchanged) return;
            }
            for (const [index, check] of checks.entries()) {
              progress?.step(
                `Candidate: check ${index + 1} of ${checks.length}`,
              );
              const observer = observeTests(check.testMarker);
              const execution = await execute(
                ctx,
                policy,
                "candidate",
                "check",
                check.command,
                observer,
              );
              if (!execution) break;
              check.execution = execution;
              check.result = classifyCheck(check, execution, observer.signs);
              if (check.result !== "passed")
                progress?.step(
                  `Candidate: check ${index + 1} of ${checks.length} ${check.result.replace("-", " ")}`,
                );
              if (!(await unchanged(execution))) break;
            }
          },
        ),
      );
    }
    // 3. A check that failed is run on the original code, to report pre-existing failures apart.
    const failed = checks.filter((check) => check.result === "failed");
    if (failed.length > 0 && !ctx.deadlinePassed) {
      keep(
        await withCopy(
          ctx,
          "base",
          run.base.commit,
          [],
          handoff.setup,
          async (policy, unchanged) => {
            for (const check of failed) {
              const observer = observeTests(check.testMarker);
              const execution = await execute(
                ctx,
                policy,
                "base",
                "check",
                check.command,
                observer,
              );
              if (!execution) break;
              check.baseExecution = execution;
              if (!(await unchanged(execution))) {
                check.comparison = "inconclusive";
                break;
              }
              check.comparison = compareFailure(
                check.execution!,
                execution,
                classifyCheck(check, execution, observer.signs),
              );
            }
          },
        ),
      );
    }
  }

  const clean = (text: string) => redact(text, ctx.replacements);
  const reasons = (
    blocking.length ? blocking : judge(ctx, regression, checks, copies)
  ).map(clean);
  // A rejected command can itself contain a private path. Keep it out of the report and feedback.
  for (const entry of [...checks, ...rejectedCommands])
    entry.command = clean(entry.command);
  if (regression) regression.command = clean(regression.command);
  const verification: Verification = {
    schema: VERIFICATION_SCHEMA,
    runId,
    attempt: ctx.attempt,
    startedAt,
    finishedAt: now().toISOString(),
    base: run.base.commit,
    candidate: candidate.commit,
    branch: candidate.branch,
    files,
    outcome: reasons.length === 0 ? "verified" : "rejected",
    reasons,
    rejectedCommands,
    setup: handoff.setup.map((entry) => ({
      ...entry,
      command: clean(entry.command),
    })),
    copies,
    regression,
    checks,
    agent: {
      summary: handoff.summary,
      expectedFailure: spec?.expectedFailure ?? null,
      evidence: handoff.evidence,
      selfReview: handoff.selfReview,
      risks: handoff.risks,
    },
  };
  const file = verificationFile(home, runId, ctx.attempt);
  await writeFile(file, `${JSON.stringify(verification, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });

  const latest = await loadRun(runId, { home });
  if (
    latest.state !== "ready" ||
    latest.candidate?.commit !== candidate.commit
  ) {
    throw new VerificationError(
      "The candidate changed while it was being verified. The observations were kept but apply to no current commit.",
    );
  }
  await saveRun<ReadyRun>(
    home,
    {
      ...latest,
      verification: {
        attempt: ctx.attempt,
        candidate: candidate.commit,
        outcome: verification.outcome,
        file,
      },
      lastCompletedStep:
        verification.outcome === "verified"
          ? "verified candidate"
          : "verification rejected the candidate",
    },
    now,
  );
  progress?.step(
    verification.outcome === "verified"
      ? "Independent verification passed"
      : `Independent verification rejected the candidate (${reasons.length} ${reasons.length === 1 ? "reason" : "reasons"})`,
  );
  return verification;
}

/** The current verification of the run's candidate, or null if it has none or the evidence is stale. */
export async function currentVerification(
  run: RunRecord,
  options: { home?: string } = {},
): Promise<Verification | null> {
  if (
    !run.candidate ||
    !run.verification ||
    run.verification.candidate !== run.candidate.commit
  )
    return null;
  const home = await canonical(options.home ?? factoryHome());
  if (
    run.verification.file !==
    verificationFile(home, run.runId, run.verification.attempt)
  )
    return null;
  try {
    const data = JSON.parse(
      await readFile(run.verification.file, "utf8"),
    ) as Verification;
    return data?.schema === VERIFICATION_SCHEMA &&
      data.runId === run.runId &&
      data.candidate === run.candidate.commit &&
      data.attempt === run.verification.attempt &&
      data.outcome === run.verification.outcome
      ? data
      : null;
  } catch {
    return null;
  }
}

/**
 * Only the exact commit that passed verification may be published. Reads the run record afresh
 * and confirms the candidate branch still points at that commit.
 */
export async function verifiedCommit(
  runId: string,
  options: { home?: string } = {},
): Promise<string> {
  const home = await canonical(options.home ?? factoryHome());
  const run = await loadRun(runId, { home });
  const refuse = () =>
    new WorkspaceError(
      `Run ${runId} has no verified candidate commit. Only the exact commit that passed verification can be published.`,
    );
  const verification =
    run.state === "ready" ? await currentVerification(run, { home }) : null;
  if (
    verification?.outcome !== "verified" ||
    verification.candidate !== run.candidate?.commit
  )
    throw refuse();
  const head = await git(
    run.workspace.path,
    [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `refs/heads/${run.candidate.branch}^{commit}`,
    ],
    "",
  ).catch(() => "");
  if (head.trim() !== verification.candidate) throw refuse();
  return verification.candidate;
}

/**
 * The observations the agent needs to interpret a rejection, as text for its session. It holds
 * the factory's findings and sanitized output; the agent's explanation can never turn them into a pass.
 */
export function verificationFeedback(verification: Verification): string {
  const executions = [
    ...verification.copies.flatMap((copy) =>
      copy.setup.filter((execution) => !passed(execution)),
    ),
    ...(verification.regression
      ? [verification.regression.base, verification.regression.candidate]
          .filter(
            (run) =>
              run.execution && !["reproduced", "passed"].includes(run.result),
          )
          .map((run) => run.execution!)
      : []),
    ...verification.checks
      .filter((check) => check.result !== "passed")
      .flatMap((check) => [check.execution, check.baseExecution])
      .filter((execution): execution is Execution => !!execution),
  ];
  const observed = executions.map(
    (execution) =>
      `$ ${printableLine(execution.command)}\n(${COPY_NAMES[execution.copy].toLowerCase()}, ${execution.step}, ${status(execution)})\n${execution.output.trimEnd() || "(no output)"}`,
  );
  return [
    `The factory's independent verification of commit ${verification.candidate} (base ${verification.base}) rejected it:`,
    ...verification.reasons.map((reason) => `- ${reason}`),
    ...(observed.length
      ? ["", "Observed output (end of each relevant command):", ...observed]
      : []),
    "",
    "Only a new commit that passes every check again can be published. An explanation cannot replace a failed check.",
  ].join("\n");
}
