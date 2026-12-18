// Hands one prepared run to a single Codex session and turns its answer into either a committed,
// independently verified candidate or one recorded question. The agent engineers the change; the
// factory supplies the brief, enforces the restrictions and deadline, validates the result, owns
// every Git write and runs the checks itself. Any stop keeps the workspace and records the step
// and a factory-written reason.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentError, runAgent, type Preferences } from "./agent";
import { BriefError, buildBrief } from "./brief";
import { dependencyRepository, EligibilityError, readIssueComments, type IssueComment, type IssueSnapshot } from "./eligibility";
import { IsolationError, preparePolicy, type PolicyOptions } from "./execution-policy";
import { commitHandoff, HANDOFF_SCHEMA, HandoffError, parseHandoff, type ChangeHandoff } from "./handoff";
import type { Progress } from "./progress";
import { canonical, factoryHome, loadRun, runPaths, saveRun, WorkspaceError, type ClarificationRun, type FailedRun, type ReadyRun, type RunRecord } from "./run-store";
import { checkpoint, currentSupervisor, RUN_DEADLINE_MS, RunStopped, stepFailure } from "./supervisor";
import { VerificationError, verifyCandidate, type Verification } from "./verify";
import { existingBranches } from "./workspace";
export { RUN_DEADLINE_MS } from "./supervisor";

export class ImplementationError extends Error {
  constructor(message: string, readonly runId: string, readonly recordPath: string, readonly step: string,
    readonly lastCompletedStep: string, readonly workspace: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export type ImplementationResult =
  /** A committed candidate and the factory's verification of it. A rejected candidate leaves the run failed. */
  | { outcome: "candidate"; run: ReadyRun | FailedRun; record: string; handoff: ChangeHandoff; verification: Verification }
  | { outcome: "question"; run: ClarificationRun; record: string; question: string; summary: string };

export type ImplementOptions = {
  home?: string;
  now?: () => Date;
  progress?: Progress;
  /** Where to find Codex and the caller's toolchains. */
  policy?: Omit<PolicyOptions, "home">;
  preferences?: Partial<Preferences>;
  /** Defaults to the supervising run's deadline, or RUN_DEADLINE_MS after the run was created. */
  deadline?: Date;
  readComments?: (repository: ReadyRun["repository"], issue: number) => Promise<IssueComment[]>;
};

const KNOWN = [AgentError, BriefError, IsolationError, HandoffError, WorkspaceError, EligibilityError, VerificationError, RunStopped];

async function readSnapshot(path: string): Promise<IssueSnapshot> {
  const data = JSON.parse(await readFile(path, "utf8")) as IssueSnapshot;
  if (typeof data?.title !== "string" || typeof data.url !== "string" || !Array.isArray(data.labels) || !Array.isArray(data.dependencies)
    || (data.body !== null && typeof data.body !== "string")) throw new WorkspaceError("The run's issue snapshot is invalid.");
  return data;
}

export async function implementIssue(prepared: ReadyRun, options: ImplementOptions = {}): Promise<ImplementationResult> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress;
  const home = await canonical(options.home ?? factoryHome());
  const { runId } = prepared;
  const paths = runPaths(home, runId);
  const deadline = options.deadline ?? currentSupervisor()?.deadline ?? new Date(Date.parse(prepared.createdAt) + RUN_DEADLINE_MS);
  let step = "preparing the restrictions";
  // Each step starts only while the run may continue.
  const advance = (next: string) => { step = next; checkpoint(); };
  try {
    checkpoint();
    progress?.step("Preparing the restricted environment");
    const policy = await preparePolicy(prepared, { ...options.policy, home });

    advance("reading the issue");
    const issue = await readSnapshot(prepared.issue.snapshot);
    const readComments = options.readComments ?? readIssueComments;
    const comments = await readComments(prepared.repository, prepared.issue.number);
    // Publication compares the issue's comments with the ones the agent was given.
    await writeFile(paths.comments, `${JSON.stringify(comments, null, 2)}\n`, { mode: 0o600 });
    const dependencies = [];
    for (const dependency of issue.dependencies) {
      const repository = dependencyRepository(prepared.repository.host, dependency);
      dependencies.push({ ...dependency, comments: await readComments(repository, dependency.number) });
    }
    advance("listing existing branches");
    const occupied = await existingBranches(prepared);
    advance("building the brief");
    const prompt = buildBrief({ repository: prepared.repository.nameWithOwner, issue, comments, dependencies, occupied, deadline, now: now() });
    await writeFile(join(paths.directory, "brief.md"), prompt, { mode: 0o600 });

    advance("running Codex");
    progress?.step("Confirming the ChatGPT sign-in and sandbox restrictions, then starting Codex");
    const { result } = await runAgent(runId, policy, {
      prompt, schema: HANDOFF_SCHEMA, home, now, deadline, ...(options.preferences ? { preferences: options.preferences } : {}),
      onEvent: event => progress?.event(event),
    });

    advance("validating the agent's result");
    progress?.step("Validating the agent's result");
    const handoff = parseHandoff(result);
    if (handoff.outcome === "question") {
      const latest = await loadRun(runId, { home });
      if (latest.state !== "ready") throw new WorkspaceError(`Run ${runId} changed state while Codex was working.`);
      checkpoint();
      const run = await saveRun<ClarificationRun>(home, {
        ...latest, state: "needs-clarification", question: handoff.question, lastCompletedStep: "agent asked a question",
      }, now);
      checkpoint();
      return { outcome: "question", run, record: paths.record, question: handoff.question, summary: handoff.summary };
    }

    advance("committing the candidate");
    progress?.step(`Checking the proposed files and committing them on ${handoff.branch}`);
    await commitHandoff(runId, handoff, policy, { home, now, deadline });

    advance("verifying the candidate");
    progress?.step("Verifying the candidate independently in clean copies");
    const verification = await verifyCandidate(runId, handoff, { home, now, deadline, ...(progress ? { progress } : {}), ...(options.policy ? { policy: options.policy } : {}) });
    checkpoint();
    let run = await loadRun(runId, { home }) as ReadyRun | FailedRun;
    // Correcting a rejected candidate comes with #8; until then the run stops here.
    if (verification.outcome !== "verified" && run.state === "ready") {
      run = await saveRun<FailedRun>(home, { ...run, state: "failed", failure: { step, reason: `Independent verification rejected the candidate: ${verification.reasons[0]}` } }, now);
    }
    return { outcome: "candidate", run, record: paths.record, handoff, verification };
  } catch (error) {
    const known = KNOWN.some(type => error instanceof type);
    const failure = stepFailure(step, error, known ? (error as Error).message : "The run stopped unexpectedly.");
    let latest: RunRecord | null = await loadRun(runId, { home }).catch(() => null);
    // A handoff that fails after creating its branch has already recorded the failure.
    if (latest?.state === "needs-clarification" && failure.stoppedBy) {
      // A stop during the final write supersedes the question. Failed records cannot carry it.
      const { question, ...details } = latest;
      latest = { ...details, state: "ready" };
    }
    if (latest?.state === "ready") {
      latest = await saveRun(home, { ...latest, state: "failed", failure } as RunRecord, now).catch(() => latest);
    }
    throw new ImplementationError(failure.reason, runId, paths.record, latest?.state === "failed" ? latest.failure.step : step,
      latest?.lastCompletedStep ?? prepared.lastCompletedStep, prepared.workspace.path, { cause: error });
  }
}
