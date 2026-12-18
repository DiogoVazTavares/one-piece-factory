import { checkEligibility, EligibilityError } from "./eligibility";
import { ExistingWorkError, loadRun, prepareWorkspace, WorkspaceError, type RunRecord } from "./workspace";
import { version } from "../package.json";
import { existsSync } from "node:fs";
import { parseArguments, UsageError, type Command } from "./arguments";
import { printable, printableLine as line } from "./printable";
import { ImplementationError, implementIssue, type ImplementationResult } from "./implement";
import { createProgress, progressMode } from "./progress";
import { comparisonText } from "./verification-evidence";
import type { Execution, TestRun, Verification } from "./verify";
import { createSupervisor, RUN_DEADLINE_MS, RunStopped, stopOf, supervise, type StopReason, type Supervisor } from "./supervisor";

export const HELP = `One Piece Factory — turn one GitHub issue into a draft pull request.

Usage:
  one-piece run <issue-number> [--verbose] [--restart] [--no-attribution]
  one-piece --help
  one-piece --version

Submit a positive issue number from the target Git checkout, for example:
  one-piece run 42

Options:
  --verbose         Show detailed, sanitized execution events.
  --restart         Start fresh after an unsuccessful run, preserving prior work.
  --no-attribution  Omit the factory name and run ID from the PR footer.
  -h, --help        Show this help (also available after run).
  -v, --version     Show the installed version.

Runs stay in the foreground and stop after 60 minutes from submission. Ctrl+C
or exhausted Codex quota also stops a run. The factory then stops every process
it started, records the reason and last completed step, keeps the workspace and
exits unsuccessfully. Codex never falls back to another provider or API key.

This release checks eligibility, prepares an isolated worktree with a run
record under ~/.one-piece (or ONE_PIECE_HOME) and gives the issue to one
restricted Codex session. Progress goes to stderr. The factory commits the
agent's proposed change locally and verifies it independently in clean copies,
or reports the agent's one question, and keeps the workspace. A rejected
candidate goes back to the same Codex session once for correction, and the
corrected commit is verified again from scratch. A repeat submission reports
existing work; --restart begins a new run and workspace once the latest run
has stopped, leaving it untouched. Publication and
attribution will arrive later.
`;

const indent = (text: string) => printable(text).trim().split("\n").map(line => `    ${line}`).join("\n");
const diagnostic = (text: string) => console.error(line(text));
const where = (run: RunRecord) => `workspace ${run.workspace.path}${run.workspace.branch ? `, branch ${run.workspace.branch}` : ""}`;

const observed = (execution: Execution | null) => !execution ? "not run"
  : execution.timedOut ? "timed out" : execution.signal ? `stopped by signal ${execution.signal}` : `exit ${execution.status}`;
const testRun = (run: TestRun) => `${run.result.replace("-", " ")} (${observed(run.execution)})`;

/** What the factory itself ran and observed, kept apart from the agent's report. */
function verificationReport(verification: Verification, title = "Independent verification") {
  console.log(`${title} (run by the factory) of ${verification.candidate} against base ${verification.base}:`);
  for (const copy of verification.copies) {
    const setup = copy.setup.length ? ` · setup: ${copy.setup.map(execution => observed(execution)).join(", ")}` : "";
    console.log(`  Clean copy ${copy.label} (tree ${copy.tree})${setup}`);
  }
  const { regression } = verification;
  if (regression) {
    console.log(`  Regression test ${line(regression.test)}: ${line(regression.command)}`);
    console.log(`    Original code with the test changes: ${testRun(regression.base)}`);
    console.log(`    Candidate: ${testRun(regression.candidate)}`);
  }
  for (const check of verification.checks) {
    const base = check.comparison ? ` · original code: ${observed(check.baseExecution)} · ${comparisonText[check.comparison]}` : "";
    console.log(`  ${check.result === "passed" ? "Passed" : "Not passed"} [${check.kind}] ${line(check.command)}: ${observed(check.execution)}${base}`);
  }
  for (const rejected of verification.rejectedCommands) console.log(`  Rejected before running: ${line(rejected.command)} (${rejected.reason})`);
  if (verification.outcome === "verified") {
    console.log("  Result: verified. Only this exact commit is eligible for publication.");
  } else {
    console.log(`  Result: rejected.\n${verification.reasons.map(reason => `  - ${line(reason)}`).join("\n")}`);
  }
  console.log(`  Not independently verified: the agent's evidence, self-review and risks above, and any behavior the checks above do not exercise.`);
}

/** The agent's account stays separate from anything the factory established itself. */
function report(result: ImplementationResult) {
  const { run } = result;
  if (result.outcome === "question") {
    console.log(`Question for the maintainer: ${line(result.question)}`);
    console.log(`Agent summary:\n${indent(result.summary)}`);
    diagnostic(`Run ${run.runId} stopped: the agent needs a product decision before implementing. Nothing was committed.`
      + ` Workspace preserved: ${run.workspace.path}. Record: ${result.record}.`
      + " Answer on the issue, then resubmit with --restart for a fresh attempt; this one is kept.");
    return 1;
  }
  const { handoff } = result;
  const candidate = run.candidate!;
  console.log(`Candidate: ${candidate.commit} on branch ${line(candidate.branch)} (committed locally by the factory)`);
  console.log(`Files (${candidate.files.length}): ${line(candidate.files.join(", "))}`);
  console.log(`Change type: ${handoff.changeType.replace("_", " ")}`);
  if (handoff.setup.length) console.log(`Proposed setup for each clean copy:\n${result.verification.setup.map(entry => `  - ${line(entry.command)}\n${indent(entry.purpose)}`).join("\n")}`);
  console.log(`Proposed checks for independent verification:\n${result.verification.checks.map(check => `  - [${check.kind}] ${line(check.command)}\n${indent(check.purpose)}`).join("\n")}`);
  if (result.verification.regression) {
    const { test, command, testFiles, testMarker, failureMarker } = result.verification.regression;
    const expectedFailure = result.verification.agent.expectedFailure ?? "";
    console.log(`Regression test: ${line(test)}\n  Command: ${line(command)}\n  Test-only files: ${line(testFiles.join(", "))}`
      + `\n  Shows it ran: ${line(testMarker)}\n  Shows the defect: ${line(failureMarker)}\n  Expected failure on the base:\n${indent(expectedFailure)}`);
  }
  console.log("Agent's report (its own account, separate from the factory's verification):");
  console.log(`  Summary:\n${indent(handoff.summary)}`);
  console.log(`  Evidence:\n${handoff.evidence.map(item => `  - ${line(item.command)}\n${indent(item.observed)}`).join("\n")}`);
  console.log(`  Self-review:\n${indent(handoff.selfReview)}`);
  console.log(`  Risks:${handoff.risks.length ? `\n${handoff.risks.map(risk => `  - ${line(risk)}`).join("\n")}` : " none reported"}`);
  console.log(`Suggested pull request: ${line(handoff.pullRequest.title)}`);
  const { correction } = result;
  if (correction) {
    verificationReport(correction.rejected, "First verification, before the correction");
    console.log(`Correction: the rejection went back to Codex session ${run.correction?.sessionId ?? "(unknown)"}; the factory committed its edits as ${candidate.commit} and discarded the earlier evidence.`);
  }
  verificationReport(result.verification, correction ? "Verification of the corrected candidate" : "Independent verification");
  if (result.verification.outcome === "verified") {
    diagnostic(`Run ${run.runId}: the candidate passed independent verification. Publication is not implemented yet.`
      + ` The candidate commit and workspace are preserved: ${run.workspace.path}. Record: ${result.record}.`);
  } else {
    diagnostic(`Run ${run.runId} stopped: independent verification rejected the ${correction ? "corrected " : ""}candidate, so it will not be published.`
      + (run.state === "failed" ? ` ${run.failure.reason}` : "")
      + ` The candidate commit and workspace are preserved: ${run.workspace.path}. Record: ${result.record}.`);
  }
  return 1;
}

const STOPPING: Record<StopReason, string> = {
  interrupted: "Interrupted: stopping every process the run started",
  deadline: "Deadline reached: stopping every process the run started",
  quota: "Codex usage limit reached: stopping every process the run started",
};

/** Reports a stopped run from its record, which the failing step has already written. */
async function reportStop(stop: RunStopped, error: unknown, stage: string, supervisor: Supervisor) {
  const recorded = error instanceof ImplementationError || error instanceof WorkspaceError ? error : null;
  const run = recorded?.runId ? await loadRun(recorded.runId).catch(() => null) : null;
  if (!run && recorded?.runId) {
    const details = recorded instanceof ImplementationError
      ? ` Last completed step: ${recorded.lastCompletedStep}. Workspace: ${recorded.workspace}.` : "";
    const step = recorded instanceof ImplementationError ? recorded.step : stage;
    diagnostic(`Run ${recorded.runId} stopped while ${step}: ${stop.message}${details}`
      + ` Uncertain remote effects: ${supervisor.uncertainRemoteEffects.join("; ") || "none"}.`
      + ` Could not confirm the run record: ${recorded.recordPath}.`);
  } else if (!run) {
    diagnostic(`Stopped while ${stage}: ${stop.message} No work was started.`);
  } else {
    const failure = run.state === "failed" ? run.failure : null;
    if (!failure?.stoppedBy) diagnostic("Could not confirm the stop in the run record.");
    const uncertain = failure?.uncertainRemoteEffects ?? supervisor.uncertainRemoteEffects;
    const workspace = existsSync(run.workspace.path) ? `Workspace preserved: ${run.workspace.path}.` : "No workspace was created.";
    diagnostic(`Run ${run.runId} stopped while ${failure?.step ?? stage}: ${failure?.reason ?? stop.message}`
      + ` Last completed step: ${run.lastCompletedStep}. ${workspace}`
      + ` Uncertain remote effects: ${uncertain.length ? uncertain.join("; ") : "none"}. Record: ${recorded!.recordPath}.`);
  }
  return stop.reason === "interrupted" ? 130 : 1;
}

export type MainOptions = {
  /** The whole run's time limit from submission. Tests use a short one. */
  deadlineMs?: number;
};

async function submit(command: Extract<Command, { kind: "run" }>, options: MainOptions): Promise<number> {
  const progress = createProgress({
    mode: progressMode({ verbose: command.verbose, terminal: process.stderr.isTTY === true }),
    write: text => process.stderr.write(text), columns: process.stderr.columns,
  });
  const supervisor = createSupervisor({
    deadline: new Date(Date.now() + (options.deadlineMs ?? RUN_DEADLINE_MS)),
    onStop: reason => progress.step(STOPPING[reason]),
  });
  let interrupts = 0;
  const interrupt = () => {
    // A second interrupt skips recording; the exit hook still stops every process.
    if (++interrupts > 1) {
      progress.done();
      diagnostic("Stopped immediately. The run record may not show this interruption.");
      process.exit(130);
    }
    supervisor.stop("interrupted");
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupt);
  let stage = "checking issue eligibility";
  const submittedAt = new Date();
  try {
    const result: ImplementationResult = await supervise(supervisor, async () => {
      progress.step("Checking issue eligibility");
      const issue = await checkEligibility(command.issue);
      console.log(line(`Eligible: ${issue.url} — ${issue.title}`));
      stage = "preparing the workspace";
      progress.step(command.restart ? "Preparing a fresh attempt in a new isolated workspace" : "Preparing an isolated workspace");
      const run = await prepareWorkspace(issue, { restart: command.restart, submittedAt });
      if (run.restartOf) {
        const previous = await loadRun(run.restartOf).catch(() => null);
        console.log(line(`Restarting after run ${run.restartOf}${previous ? ` (${previous.state}): ${where(previous)}` : ""}. It is kept unchanged.`));
      }
      console.log(line(`Run ${run.runId}: workspace ${run.workspace.path}`));
      console.log(line(`Base: ${run.base.remote}/${run.base.branch} at ${run.base.commit}`));
      stage = "implementing the issue";
      return implementIssue(run, { progress });
    });
    progress.done();
    return report(result);
  } catch (error) {
    progress.done();
    const stop = stopOf(error) ?? (supervisor.stopped ? new RunStopped(supervisor.stopped) : null);
    if (!stop) throw error;
    return await reportStop(stop, error, stage, supervisor);
  } finally {
    supervisor.close();
    for (const signal of signals) process.off(signal, interrupt);
  }
}

export async function main(args: readonly string[], options: MainOptions = {}): Promise<number> {
  try {
    const command = parseArguments(args);
    switch (command.kind) {
      case "help": console.log(HELP); return 0;
      case "version": console.log(version); return 0;
      case "run": return await submit(command, options);
    }
  } catch (error) {
    if (error instanceof EligibilityError) {
      diagnostic(`Cannot start: ${error.message} No work was started.`);
      return 1;
    }
    if (error instanceof ExistingWorkError) {
      diagnostic(`${error.message} No new work was started.`);
      return 1;
    }
    if (error instanceof ImplementationError) {
      diagnostic(`Run ${error.runId} stopped while ${error.step}: ${error.message}`
        + ` Last completed step: ${error.lastCompletedStep}. Workspace preserved: ${error.workspace}. Record: ${error.recordPath}.`);
      return 1;
    }
    if (error instanceof WorkspaceError) {
      const record = error.runId ? ` Run ${error.runId} stopped; record: ${error.recordPath}.` : " No work was started.";
      diagnostic(`Cannot prepare the workspace: ${error.message}${record}`);
      return 1;
    }
    if (!(error instanceof UsageError)) throw error;
    console.error(`Error: ${line(error.message)}\n\n${HELP}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
