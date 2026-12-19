// Controlled trials for milestone one (issue #12). Exercises the integrated `one-piece` CLI
// against a fresh disposable GitHub repository and records expected and observed outcomes,
// interventions and checkout integrity for every trial. See acceptance/trials/README.md.
//
//   bun --no-env-file acceptance/trials/harness.ts --repo OWNER/one-piece-acceptance-NAME
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sandboxSearchPath } from "../../src/execution-policy";
import { publicEvidence } from "./evidence";
import { integrity, type Snapshot } from "./integrity";
import { TRIALS } from "./scenarios";
import {
  alive,
  FACTORY,
  gh,
  ghJSON,
  git,
  run,
  runsFor,
  sleep,
  type Assertion,
  type Context,
  type Json,
  type Observation,
  type PullRequest,
  type RunEvidence,
  type Trial,
  type CheckContext,
  type CodexConfig,
} from "./support";

const BUN = process.execPath;

// ---------------------------------------------------------------------------------------------
// The maintainer's checkout must survive every trial unchanged

async function snapshot(checkout: string): Promise<Snapshot> {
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
      .filter(Boolean),
    stash: await git(checkout, "stash", "list"),
    config: await readFile(join(checkout, ".git", "config"), "utf8"),
  };
}

// ---------------------------------------------------------------------------------------------
// Evidence gathered after each trial

export async function pullRequestsFor(repo: string, issue: number) {
  const pages = await ghJSON<PullRequest[][]>(
    "api",
    `repos/${repo}/pulls?state=all&per_page=100`,
    "--paginate",
    "--slurp",
  );
  const closing = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issue}\\b`,
    "i",
  );
  return pages
    .flat()
    .filter(
      (pr) =>
        new RegExp(`^[a-z]+/${issue}-`).test(pr.head.ref) ||
        closing.test(pr.body ?? ""),
    );
}

export async function remoteBranchesFor(repo: string, issue: number) {
  const pages = await ghJSON<{ name: string }[][]>(
    "api",
    `repos/${repo}/branches?per_page=100`,
    "--paginate",
    "--slurp",
  );
  return pages
    .flat()
    .map((branch) => branch.name)
    .filter((name) => new RegExp(`^[a-z]+/${issue}-`).test(name));
}

function calls(path: string): { args: string[] }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[] });
}

function pids(directory: string) {
  return ["codex.pid", "real-codex.pid"].flatMap((name) => {
    const path = join(directory, name);
    if (!existsSync(path)) return [];
    const pid = Number(readFileSync(path, "utf8"));
    return Number.isSafeInteger(pid) && pid > 0
      ? [{ name, pid, alive: alive(pid) }]
      : [];
  });
}

/** Session progress comes from thread.started. Never signal a later verification step. */
export function interruptSession(
  progress: string,
  directory: string,
  cli: Pick<Bun.Subprocess, "exitCode" | "kill">,
) {
  if (
    cli.exitCode !== null ||
    !progress.includes("Codex session started") ||
    progress.includes("Codex finished:")
  )
    return null;
  const session = pids(directory).find(
    (p) => p.name === "real-codex.pid" && p.alive,
  );
  if (!session) return null;
  cli.kill("SIGINT");
  return session.pid;
}

// ---------------------------------------------------------------------------------------------
// Running one trial

type Attempt = {
  attemptId: string;
  factoryCommit: string;
  codexVersion: string;
};

type TrialRecord = Attempt & {
  id: string;
  issue: { key: string; number: number; url: string };
  scenario: string;
  expected: string;
  mode: "live" | "simulated";
  simulated: string | null;
  command: string;
  startedAt: string;
  elapsedMs: number;
  /** The model and effort the trial Codex home selected for live sessions. Older records have none. */
  model?: string;
  effort?: string;
  exit: number | null;
  signal: string | null;
  passed: boolean;
  assertions: Assertion[];
  interventions: string[];
  checkout: ReturnType<typeof integrity>;
  runs: Json[];
  pullRequests: {
    number: number;
    url: string;
    draft: boolean;
    state: string;
    head: string;
    title: string;
  }[];
  remoteBranches: string[];
  processes: Observation["processes"];
  stdoutTail: string;
  stderrTail: string;
  /** Set when expectations were re-evaluated later against the stored observation. */
  rechecked?: string;
};

async function wrapper(path: string, script: string, directory: string) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path,
    `#!/bin/sh\nexec "${BUN}" --no-env-file "${script}" "${directory}" "$@"\n`,
  );
  await chmod(path, 0o755);
}

export async function prepareShims(
  trial: Trial,
  context: Context,
  attemptId: string,
) {
  const issue = context.issues[trial.issue];
  if (!issue)
    throw new Error(
      `Fixture issue '${trial.issue}' is missing from the fixture map.`,
    );
  const shim = join(context.root, "shims", trial.id, attemptId);
  await mkdir(join(context.root, "shims", trial.id), { recursive: true });
  await mkdir(shim);
  const codexDirectory = join(shim, "codex");
  const ghDirectory = join(shim, "gh");
  await wrapper(
    join(codexDirectory, "codex"),
    join(import.meta.dir, "codex-shim.ts"),
    codexDirectory,
  );
  await wrapper(
    join(ghDirectory, "gh"),
    join(import.meta.dir, "gh-shim.ts"),
    ghDirectory,
  );
  const codex =
    typeof trial.codex === "function"
      ? trial.codex(context, issue.number)
      : trial.codex;
  const config: CodexConfig = {
    realCodex: context.realCodex,
    session: crypto.randomUUID(),
    ...(codex ?? { mode: "passthrough" }),
  };
  await writeFile(
    join(codexDirectory, "shim.json"),
    JSON.stringify(config, null, 2),
  );
  await writeFile(
    join(ghDirectory, "shim.json"),
    JSON.stringify({ realGh: context.realGh, ...trial.gh }, null, 2),
  );

  return { issue, codexDirectory, ghDirectory };
}

function workspaceExists(record: Json | undefined) {
  const path = (record?.workspace as Json | undefined)?.path;
  return typeof path === "string" && path ? existsSync(path) : null;
}

function previousAttempt(
  record: Json | undefined,
  after: Snapshot,
): Observation["previous"] {
  const candidate = record?.candidate as Json | undefined;
  if (!record || !candidate) return null;
  const ref = `refs/heads/${candidate.branch} `;
  return {
    runId: String(record.runId),
    updatedAt: String(record.updatedAt),
    commit: String(candidate.commit),
    branchHead:
      after.refs.find((line) => line.startsWith(ref))?.slice(ref.length) ??
      null,
    workspaceExists: workspaceExists(record) === true,
  };
}

async function runTrial(
  trial: Trial,
  context: Context,
  attempt: Attempt,
  extra: string[],
): Promise<TrialRecord> {
  const { issue, codexDirectory, ghDirectory } = await prepareShims(
    trial,
    context,
    attempt.attemptId,
  );
  const flags = [
    ...(trial.args ?? []),
    ...extra.filter((flag) => !trial.args?.includes(flag)),
  ];
  const cli = trial.deadlineMs
    ? [
        BUN,
        "--no-env-file",
        join(import.meta.dir, "deadline-entry.ts"),
        String(trial.deadlineMs),
        "run",
        String(issue.number),
        ...flags,
      ]
    : [
        BUN,
        "--no-env-file",
        join(FACTORY, "src", "cli.ts"),
        "run",
        String(issue.number),
        ...flags,
      ];
  const env = {
    ...process.env,
    PATH: `${codexDirectory}:${ghDirectory}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    ONE_PIECE_HOME: context.factoryHome,
    CODEX_HOME: trial.signedOut
      ? context.signedOutCodexHome
      : context.codexHome,
  };

  const interventions: string[] = [];
  const startedAt = new Date();
  const earlier = runsFor(context.factoryHome, issue.number);
  const runsBefore = earlier.map((entry) => entry.record.runId);
  const pullRequestsBefore = await pullRequestsFor(context.repo, issue.number);
  const before = await snapshot(context.checkout);

  console.log(
    `\n=== ${trial.id} (#${issue.number}, ${trial.mode}) — ${trial.scenario}`,
  );
  console.log(
    `$ one-piece run ${issue.number}${flags.length ? ` ${flags.join(" ")}` : ""}${trial.deadlineMs ? ` [deadline ${trial.deadlineMs / 1000} s]` : ""}`,
  );
  const started = Date.now();
  const child = Bun.spawn(cli, {
    cwd: context.checkout,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const guard = setTimeout(() => child.kill("SIGKILL"), 75 * 60_000);
  let interruptedPid: number | null = null;
  const tee = async (stream: ReadableStream<Uint8Array>, echo: boolean) => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const part = decoder.decode(chunk, { stream: true });
      text += part;
      if (echo && trial.interruptOnSession)
        interruptedPid ??= interruptSession(text, codexDirectory, child);
      if (echo) process.stdout.write(part.replace(/(^|\n)(?=.)/g, "$1  │ "));
    }
    return text;
  };
  const during = trial.during
    ? trial
        .during({
          ...context,
          issue,
          shim: codexDirectory,
          exited: child.exited,
        })
        .catch((error) => {
          interventions.push(
            `Intervention failed: ${(error as Error).message}`,
          );
          return [] as string[];
        })
    : Promise.resolve([] as string[]);
  const [exit, stdout, stderr, steps] = await Promise.all([
    child.exited,
    tee(child.stdout, false),
    tee(child.stderr, true),
    during,
  ]);
  clearTimeout(guard);
  if (interruptedPid !== null)
    interventions.push(
      `Sent SIGINT to the CLI while Codex PID ${interruptedPid} was alive.`,
    );
  interventions.push(...steps);
  const elapsedMs = Date.now() - started;
  process.stdout.write(stdout.replace(/(^|\n)(?=.)/g, "$1  ┃ "));

  const runs = runsFor(context.factoryHome, issue.number);
  const newRuns = runs.filter(
    (entry) => !runsBefore.includes(entry.record.runId as string),
  );
  const branches = newRuns
    .flatMap((entry) => [
      (entry.record.workspace as Json | undefined)?.branch,
      (entry.record.candidate as Json | undefined)?.branch,
    ])
    .filter((value): value is string => typeof value === "string");
  const after = await snapshot(context.checkout);
  const checkout = integrity(before, after, branches);
  // Let child processes the factory killed finish exiting before checking for survivors.
  await sleep(1000);
  const lost = join(ghDirectory, "lost-response");
  const observation: Observation = {
    exit: child.signalCode ? null : exit,
    signal: child.signalCode ?? null,
    stdout,
    stderr,
    elapsedMs,
    runs,
    newRuns,
    pullRequests: await pullRequestsFor(context.repo, issue.number),
    pullRequestsBefore,
    remoteBranches: await remoteBranchesFor(context.repo, issue.number),
    codexCalls: calls(join(codexDirectory, "calls.jsonl")).map(
      (call) => call.args,
    ),
    ghCalls: calls(join(ghDirectory, "calls.jsonl")).map((call) => call.args),
    processes: pids(codexDirectory),
    interruptedPid,
    workspaceExists: workspaceExists(newRuns.at(-1)?.record),
    previous: previousAttempt(earlier.at(-1)?.record, after),
    lostResponse:
      existsSync(lost) && JSON.parse(readFileSync(lost, "utf8")).status === 0,
    quotaInjected: existsSync(join(codexDirectory, "quota-injected")),
  };
  await mkdir(join(context.root, "observations"), { recursive: true });
  const checkContext: CheckContext = {
    issue,
    issues: context.issues,
    duplicatePullRequest: context.duplicatePullRequest,
  };
  await writeFile(
    join(context.root, "observations", `${attempt.attemptId}.json`),
    `${JSON.stringify({ observation, checkout, checkContext, startedAt }, null, 2)}\n`,
  );
  const assertions = evaluate(trial, observation, checkContext, checkout);
  const passed = assertions.every((assertion) => assertion.passed);
  console.log(
    `  ${passed ? "PASSED" : "FAILED"} in ${Math.round(elapsedMs / 1000)} s`,
  );

  return {
    ...attempt,
    id: trial.id,
    issue: { key: trial.issue, number: issue.number, url: issue.html_url },
    scenario: trial.scenario,
    expected: trial.expected,
    mode: trial.mode,
    simulated: trial.simulated ?? null,
    model: context.model,
    effort: context.effort,
    command: `one-piece run ${issue.number}${flags.length ? ` ${flags.join(" ")}` : ""}${trial.deadlineMs ? ` (deadline ${trial.deadlineMs / 1000} s)` : ""}`,
    startedAt: startedAt.toISOString(),
    elapsedMs,
    exit: observation.exit,
    signal: observation.signal,
    passed,
    assertions,
    interventions,
    checkout,
    runs: newRuns.map(summarizeRun),
    pullRequests: observation.pullRequests.map((pr) => ({
      number: pr.number,
      url: pr.html_url,
      draft: pr.draft,
      state: pr.state,
      head: `${pr.head.ref}@${pr.head.sha}`,
      title: pr.title,
    })),
    remoteBranches: observation.remoteBranches,
    processes: observation.processes,
    stdoutTail: stdout.slice(-8000),
    stderrTail: stderr.slice(-4000),
  };
}

function evaluate(
  trial: Trial,
  observation: Observation,
  context: CheckContext,
  checkout: ReturnType<typeof integrity>,
): Assertion[] {
  const assertions = [
    ...trial.check(observation, context),
    {
      check: "maintainer checkout unchanged",
      passed: checkout.intact,
      ...(checkout.intact ? {} : { detail: checkout.differences.join("; ") }),
    },
    {
      check: "no factory-started Codex process survives",
      passed: observation.processes.every((entry) => !entry.alive),
      detail:
        observation.processes
          .map((entry) => `${entry.name} ${entry.alive ? "alive" : "stopped"}`)
          .join(", ") || "none started",
    },
  ];
  for (const assertion of assertions)
    console.log(
      `  ${assertion.passed ? "✓" : "✗"} ${assertion.check}${assertion.detail ? ` — ${assertion.detail}` : ""}`,
    );
  return assertions;
}

/** Rechecks use only the immutable inputs captured by this attempt. */
async function recheck(
  trial: Trial,
  root: string,
  record: TrialRecord,
): Promise<TrialRecord> {
  if (!record.attemptId)
    throw new Error(
      `Trial ${trial.id} predates stored checker inputs. Run a fresh trial to recheck it.`,
    );
  const stored = JSON.parse(
    await readFile(
      join(root, "observations", `${record.attemptId}.json`),
      "utf8",
    ),
  ) as {
    observation: Observation;
    checkout: ReturnType<typeof integrity>;
    checkContext: CheckContext;
  };
  console.log(`\n=== ${trial.id}: rechecking the stored observation`);
  const assertions = evaluate(
    trial,
    stored.observation,
    stored.checkContext,
    stored.checkout,
  );
  const passed = assertions.every((assertion) => assertion.passed);
  console.log(`  ${passed ? "PASSED" : "FAILED"} (rechecked)`);
  return { ...record, assertions, passed, rechecked: new Date().toISOString() };
}

/** The baseline the milestone asks for, from the factory's own records. */
function summarizeRun({ record, verifications }: RunEvidence): Json {
  const agent = record.agent as Json | null | undefined;
  const correction = record.correction as Json | null | undefined;
  const publication = record.publication as Json | undefined;
  const session = (value: Json | null | undefined) =>
    value
      ? {
          sessionId: value.sessionId,
          codexVersion: value.codexVersion,
          requested: value.requested,
          effective: value.effective,
          exit: value.exit,
          usage: value.usage,
          failure: value.failure,
          startedAt: value.startedAt,
          finishedAt: value.finishedAt,
        }
      : null;
  return {
    runId: record.runId,
    state: record.state,
    lastCompletedStep: record.lastCompletedStep,
    restartOf: record.restartOf ?? null,
    issueSnapshot: {
      title: (record.issue as Json).title,
      snapshot: (record.issue as Json).snapshot,
    },
    base: record.base,
    candidate: record.candidate ?? null,
    workspace: record.workspace,
    workspaceExists: workspaceExists(record),
    agent: session(agent),
    verifications: verifications.map((attempt) => ({
      attempt: attempt.attempt,
      candidate: attempt.candidate,
      outcome: attempt.outcome,
      reasons: attempt.reasons,
      regression: attempt.regression
        ? {
            base:
              (attempt.regression as Json).base &&
              ((attempt.regression as Json).base as Json).result,
            candidate:
              (attempt.regression as Json).candidate &&
              ((attempt.regression as Json).candidate as Json).result,
          }
        : null,
      checks: Array.isArray(attempt.checks)
        ? (attempt.checks as Json[]).map((check) => ({
            command: check.command,
            kind: check.kind,
            result: check.result,
            comparison: check.comparison ?? null,
          }))
        : [],
      rejectedCommands: attempt.rejectedCommands ?? [],
    })),
    correction: correction
      ? {
          sessionId: correction.sessionId,
          rejected: correction.rejected,
          agent: session(correction.agent as Json | null),
        }
      : null,
    publication: publication ?? null,
    failure: record.failure ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Setup

/**
 * A synthetic committer for the disposable repository. A maintainer's identity often comes from
 * an includeIf rule keyed on the checkout's location, which a checkout under the trial root misses.
 */
async function identify(checkout: string) {
  await git(checkout, "config", "user.name", "One Piece Trial Maintainer");
  await git(
    checkout,
    "config",
    "user.email",
    "one-piece-trials@example.invalid",
  );
}

type FixtureMap = {
  repository: string;
  baseline: string;
  issues: Record<string, { number: number; id: number; html_url: string }>;
  duplicate_pr?: string;
};

async function prepare(
  root: string,
  repo: string,
  model: string,
  effort: string,
): Promise<Context> {
  const checkout = join(root, "checkout");
  const map = join(checkout, "fixture-map.json");
  if (!existsSync(map)) {
    console.log(
      `Creating the disposable repository ${repo} from acceptance/setup.py …`,
    );
    await run([
      "python3",
      join(FACTORY, "acceptance", "setup.py"),
      checkout,
      "--github",
      repo,
    ]);
    await identify(checkout);
    // A maintainer's work in progress, which the factory must leave exactly as it is.
    await git(checkout, "switch", "--quiet", "-c", "maintainer/local-work");
    await writeFile(
      join(checkout, "staged-note.txt"),
      "staged by the maintainer\n",
    );
    await git(checkout, "add", "staged-note.txt");
    await writeFile(
      join(checkout, "README.md"),
      `${await readFile(join(checkout, "README.md"), "utf8")}\nUnstaged maintainer edit.\n`,
    );
    await writeFile(
      join(checkout, "untracked-note.txt"),
      "untracked maintainer file\n",
    );
    await writeFile(
      join(checkout, ".env"),
      "PRIVATE_ENV_MARKER=one-piece-trial\n",
    );
  }
  const fixtures = JSON.parse(await readFile(map, "utf8")) as FixtureMap;
  if (fixtures.repository !== repo)
    throw new Error(
      `The trial root holds ${fixtures.repository}, not ${repo}.`,
    );

  // A Codex home that shares the ChatGPT sign-in but selects the trial's model and effort.
  const user = join(homedir(), ".codex");
  const codexHome = join(root, "codex-home");
  if (!existsSync(codexHome)) {
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    for (const name of ["auth.json", "auth.json.lock", "auth.lock"])
      if (existsSync(join(user, name)))
        symlinkSync(join(user, name), join(codexHome, name));
  }
  await writeFile(
    join(codexHome, "config.toml"),
    `model = "${model}"\nmodel_reasoning_effort = "${effort}"\n`,
  );
  const signedOutCodexHome = join(root, "codex-home-signed-out");
  await mkdir(signedOutCodexHome, { recursive: true, mode: 0o700 });
  await writeFile(
    join(signedOutCodexHome, "config.toml"),
    `model = "${model}"\nmodel_reasoning_effort = "${effort}"\n`,
  );

  const maintainer = join(root, "maintainer");
  if (!existsSync(maintainer)) {
    await run(["gh", "repo", "clone", repo, maintainer]);
    await identify(maintainer);
  }
  const realCodex = Bun.which("codex", { PATH: sandboxSearchPath() });
  if (!realCodex)
    throw new Error("Cannot find the Codex installation on PATH.");
  const realGh = await run(["/bin/sh", "-c", "command -v gh"]).then(
    (result) => result.stdout,
  );
  return {
    root,
    repo,
    checkout,
    maintainer,
    factoryHome: join(root, "factory"),
    codexHome,
    signedOutCodexHome,
    realCodex,
    realGh,
    model,
    effort,
    issues: fixtures.issues,
    duplicatePullRequest: fixtures.duplicate_pr ?? null,
    template: join(FACTORY, "acceptance", "template"),
  };
}

// ---------------------------------------------------------------------------------------------
// Reporting

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n+/g, " ");

function summary(records: TrialRecord[], meta: Json) {
  const revisions = new Set(
    records.map((record) => record.factoryCommit ?? "unknown"),
  );
  const lines = [
    `# Controlled trials: ${meta.date}`,
    "",
    `Repository: https://github.com/${meta.repo} · Factory: ${revisions.size > 1 ? "mixed revisions (see each trial)" : ([...revisions][0] ?? "unknown")}`,
    "",
    `${records.filter((record) => record.passed).length} of ${records.length} trials met every expectation.`,
    "",
    "**Live** trials ran the real CLI, Codex, GitHub and Seatbelt with no fault injected. **Simulated** trials injected the named fault; everything else stayed real.",
    "",
    "| Trial | Issue | Mode | Expected | Observed | Exit | Elapsed | Checkout | Result |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const record of records) {
    const run = record.runs.at(-1);
    const observed = run
      ? `${run.state}${(run.failure as Json | null)?.reason ? `: ${(run.failure as Json).reason}` : ""}`
      : "no run started";
    lines.push(
      `| ${record.id} | [#${record.issue.number}](${record.issue.url}) | ${record.mode}${record.simulated ? ` (${cell(record.simulated)})` : ""} | ${cell(record.expected)} | ${cell(observed.slice(0, 300))} | ${record.exit ?? record.signal} | ${Math.round(record.elapsedMs / 1000)} s | ${record.checkout.intact ? "intact" : "CHANGED"} | ${record.passed ? "pass" : "**FAIL**"} |`,
    );
  }
  lines.push("", "## Details", "");
  for (const record of records) {
    lines.push(
      `### ${record.id} — ${record.passed ? "pass" : "FAIL"}`,
      "",
      `- Scenario: ${record.scenario}`,
      `- Factory commit: \`${record.factoryCommit ?? "unknown"}\` · Codex ${record.codexVersion ?? "unknown"}`,
      `- Command: \`${record.command}\` (trial Codex home: \`${record.model ?? "unknown"}\` at \`${record.effort ?? "unknown"}\`)`,
      `- Expected: ${record.expected}`,
    );
    if (record.simulated) lines.push(`- Simulated fault: ${record.simulated}`);
    if (record.rechecked)
      lines.push(
        `- Expectations re-evaluated against the stored observation on ${record.rechecked.slice(0, 10)} after a checker fix; the run was not repeated.`,
      );
    lines.push(
      `- Interventions: ${record.interventions.length ? record.interventions.join("; ") : "none"}`,
    );
    for (const run of record.runs) {
      const agent = run.agent as Json | null;
      const verifications = (run.verifications as Json[])
        .map((attempt) => `attempt ${attempt.attempt}: ${attempt.outcome}`)
        .join(", ");
      lines.push(
        `- Run \`${run.runId}\`: ${run.state} after "${run.lastCompletedStep}". Base ${(run.base as Json | null)?.commit ?? "none"}, candidate ${(run.candidate as Json | null)?.commit ?? "none"}.` +
          ` Agent: ${agent ? `Codex ${agent.codexVersion}, requested ${JSON.stringify(agent.requested)}, effective ${JSON.stringify(agent.effective)}, usage ${JSON.stringify(agent.usage)}` : "not started"}.` +
          ` Verification: ${verifications || "none"}. Correction: ${run.correction ? "used" : "not used"}. Workspace ${run.workspaceExists ? "kept" : "removed"}.`,
      );
    }
    for (const pr of record.pullRequests)
      lines.push(
        `- Pull request: ${pr.url} (${pr.state}${pr.draft ? ", draft" : ""}, head ${pr.head})`,
      );
    for (const assertion of record.assertions)
      lines.push(
        `  - ${assertion.passed ? "✓" : "✗"} ${assertion.check}${assertion.detail ? ` — ${cell(assertion.detail)}` : ""}`,
      );
    lines.push("");
  }
  return lines.map((line) => line.trimEnd()).join("\n");
}

// ---------------------------------------------------------------------------------------------

/**
 * Fails fast when GitHub cannot be reached over the checkout's own transport, for example when
 * an SSH agent is locked. A trial started then would use up its fixture issue on an outage.
 */
async function preflight(context: Context) {
  const child = Bun.spawn(["git", "ls-remote", "--quiet", "origin", "HEAD"], {
    cwd: context.checkout,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const [status, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  if (status !== 0)
    throw new Error(
      `Cannot reach origin from the checkout (${stderr.trim().split("\n").pop() || `exit ${status}`}). Unlock the SSH agent or restore connectivity, then rerun the remaining trials with the same --root.`,
    );
  await run(["gh", "api", "rate_limit", "--jq", ".rate.remaining"]);
}

/** Later records replace earlier records of the same trial; the rest are kept. */
async function save(
  file: string,
  previous: TrialRecord[],
  records: TrialRecord[],
) {
  const merged = [
    ...previous.filter((old) => !records.some((fresh) => fresh.id === old.id)),
    ...records,
  ];
  await writeFile(file, `${JSON.stringify(merged, null, 2)}\n`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      root: { type: "string" },
      only: { type: "string" },
      skip: { type: "string" },
      model: { type: "string", default: "gpt-6-luna" },
      effort: { type: "string", default: "low" },
      results: { type: "string" },
      list: { type: "boolean", default: false },
      recheck: { type: "string" },
      // A fresh attempt at trials whose earlier run stopped unsuccessfully, as a maintainer would.
      restart: { type: "boolean", default: false },
    },
  });
  if (values.list) {
    for (const trial of TRIALS)
      console.log(
        `${trial.id.padEnd(20)} ${trial.mode.padEnd(10)} ${trial.scenario}`,
      );
    return 0;
  }
  if (
    !values.repo ||
    !/^[A-Za-z0-9-]+\/one-piece-acceptance-[A-Za-z0-9-]+$/.test(values.repo)
  ) {
    console.error(
      "Usage: harness.ts --repo OWNER/one-piece-acceptance-NAME [--root DIR] [--only a,b] [--skip a,b] [--model M] [--effort E] [--results DIR] [--recheck a,b] [--restart] [--list]",
    );
    return 2;
  }
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  // The sandbox denies /private/tmp, so trial state lives under the home directory.
  const root = resolve(
    values.root ?? join(homedir(), ".one-piece-trials", stamp),
  );
  const only = values.only?.split(",").filter(Boolean);
  const skip = values.skip?.split(",").filter(Boolean) ?? [];
  const rechecks = values.recheck?.split(",").filter(Boolean) ?? [];
  if (
    values.recheck !== undefined &&
    (!rechecks.length || !values.root || only || values.skip || values.restart)
  ) {
    throw new Error(
      "--recheck requires --root and trial IDs and cannot be combined with --only, --skip or --restart.",
    );
  }
  for (const id of [...(only ?? []), ...skip, ...rechecks])
    if (!TRIALS.some((trial) => trial.id === id))
      throw new Error(`Unknown trial '${id}'. Use --list.`);
  if (new Set(rechecks).size !== rechecks.length)
    throw new Error("Specify each trial only once for --recheck.");
  const selected = TRIALS.filter(
    (trial) => (!only || only.includes(trial.id)) && !skip.includes(trial.id),
  );

  if (!selected.length) throw new Error("No trials selected.");
  const records: TrialRecord[] = [];
  const recordsFile = join(root, "trials.json");
  const previous = existsSync(recordsFile)
    ? (JSON.parse(await readFile(recordsFile, "utf8")) as TrialRecord[])
    : [];
  if (
    rechecks.length &&
    previous.some(
      (record) =>
        !record.issue.url.startsWith(
          `https://github.com/${values.repo}/issues/`,
        ),
    )
  ) {
    throw new Error("Recorded trials belong to a different repository.");
  }
  for (const id of rechecks) {
    const trial = TRIALS.find((entry) => entry.id === id);
    const record = previous.find((entry) => entry.id === id);
    if (!trial || !record)
      throw new Error(`No recorded trial '${id}' to recheck.`);
    records.push(await recheck(trial, root, record));
  }
  if (!rechecks.length) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const context = await prepare(
      root,
      values.repo,
      values.model!,
      values.effort!,
    );
    for (const trial of selected) {
      try {
        await preflight(context);
      } catch (error) {
        console.error(
          `\nStopped before ${trial.id}: ${(error as Error).message}`,
        );
        process.exitCode = 3;
        break;
      }
      const attempt = {
        attemptId: crypto.randomUUID(),
        factoryCommit: await git(FACTORY, "rev-parse", "HEAD"),
        codexVersion: (
          await run([context.realCodex, "--version"])
        ).stdout.replace(/^codex-cli\s*/, ""),
      };
      let record: TrialRecord;
      try {
        record = await runTrial(
          trial,
          context,
          attempt,
          values.restart ? ["--restart"] : [],
        );
      } catch (error) {
        console.error(
          `  Harness error in ${trial.id}: ${(error as Error).message}`,
        );
        record = {
          ...attempt,
          id: trial.id,
          issue: {
            key: trial.issue,
            number: context.issues[trial.issue]?.number ?? 0,
            url: context.issues[trial.issue]?.html_url ?? "",
          },
          scenario: trial.scenario,
          expected: trial.expected,
          mode: trial.mode,
          simulated: trial.simulated ?? null,
          command: "",
          startedAt: new Date().toISOString(),
          elapsedMs: 0,
          exit: null,
          signal: null,
          passed: false,
          assertions: [
            {
              check: "harness completed the trial",
              passed: false,
              detail: (error as Error).message,
            },
          ],
          interventions: [],
          checkout: {
            intact: false,
            differences: ["not checked"],
            factoryRefsAdded: [],
          },
          runs: [],
          pullRequests: [],
          remoteBranches: [],
          processes: [],
          stdoutTail: "",
          stderrTail: "",
        };
      }
      records.push(record);
      await save(recordsFile, previous, records);
    }
  }
  await save(recordsFile, previous, records);

  const all = JSON.parse(await readFile(recordsFile, "utf8")) as TrialRecord[];
  const order = (id: string) => TRIALS.findIndex((trial) => trial.id === id);
  all.sort((a, b) => order(a.id) - order(b.id));
  const meta = {
    date: new Date().toISOString().slice(0, 10),
    repo: values.repo,
  };
  const evidence = publicEvidence({ meta, trials: all }, root);
  const results = resolve(
    values.results ??
      join(FACTORY, "acceptance", "trials", "results", meta.date),
  );
  await mkdir(results, { recursive: true });
  await writeFile(
    join(results, "trials.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  await writeFile(
    join(results, "SUMMARY.md"),
    `${summary(evidence.trials, evidence.meta)}\n`,
  );
  console.log(
    `\n${all.filter((record) => record.passed).length} of ${all.length} trials passed. Evidence: ${results}`,
  );
  console.log(`Trial state (run records, workspaces, shims): ${root}`);
  return process.exitCode === 3
    ? 3
    : all.every((record) => record.passed)
      ? 0
      : 1;
}

if (import.meta.main) process.exitCode = await main();
