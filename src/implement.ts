// Hands one prepared run to a single Codex session and turns its answer into either a committed,
// independently verified candidate or one recorded question. The agent engineers the change; the
// factory supplies the brief, enforces the restrictions and deadline, validates the result, owns
// every Git write and runs the checks itself. A rejected candidate goes back to the same session
// once for correction. Any stop keeps the workspace and records the step and a factory-written
// reason.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentError, runAgent, type Preferences } from "./agent.ts";
import { BriefError, buildBrief } from "./brief.ts";
import { correctionPrompt, correctionRevision } from "./correction.ts";
import {
  dependencyRepository,
  EligibilityError,
  readIssueComments,
  type IssueComment,
  type IssueSnapshot,
} from "./eligibility.ts";
import {
  IsolationError,
  preparePolicy,
  type ExecutionPolicy,
  type PolicyOptions,
} from "./execution-policy.ts";
import {
  commitHandoff,
  commitRevision,
  HANDOFF_SCHEMA,
  HandoffError,
  parseHandoff,
  type ChangeHandoff,
  type QuestionHandoff,
} from "./handoff.ts";
import { showCandidate } from "./git-view.ts";
import type { Progress } from "./progress.ts";
import {
  agentDirectory,
  canonical,
  earlierBranches,
  factoryHome,
  loadRun,
  runPaths,
  saveRun,
  SESSION_ID,
  WorkspaceError,
  type ClarificationRun,
  type FailedRun,
  type ReadyRun,
  type RunRecord,
} from "./run-store.ts";
import {
  checkpoint,
  currentSupervisor,
  RUN_DEADLINE_MS,
  RunStopped,
  stepFailure,
  stopOf,
} from "./supervisor.ts";
import {
  VerificationError,
  verifyCandidate,
  type Verification,
  type VerifyOptions,
} from "./verify.ts";
import { existingBranches } from "./workspace.ts";
export { RUN_DEADLINE_MS } from "./supervisor.ts";

export class ImplementationError extends Error {
  readonly runId: string;
  readonly recordPath: string;
  readonly step: string;
  readonly lastCompletedStep: string;
  readonly workspace: string;
  readonly diagnosticsFile: string | undefined;

  constructor(
    message: string,
    runId: string,
    recordPath: string,
    step: string,
    lastCompletedStep: string,
    workspace: string,
    diagnosticsFile: string | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.runId = runId;
    this.recordPath = recordPath;
    this.step = step;
    this.lastCompletedStep = lastCompletedStep;
    this.workspace = workspace;
    this.diagnosticsFile = diagnosticsFile;
  }
}

export type ImplementationResult =
  /**
   * A committed candidate and the factory's verification of it. A rejected candidate leaves the
   * run failed. After a correction, `handoff` and `verification` describe the corrected commit and
   * `correction` keeps the rejected first attempt.
   */
  | {
      outcome: "candidate";
      run: ReadyRun | FailedRun;
      record: string;
      handoff: ChangeHandoff;
      verification: Verification;
      correction: Correction | null;
    }
  | (QuestionHandoff & {
      run: ClarificationRun;
      record: string;
      /** Command executions the factory observed before the question. */
      observedCommands: number;
    });

/** The first, rejected verification, and the handoff whose candidate it rejected. */
export type Correction = { rejected: Verification; handoff: ChangeHandoff };

export type ImplementOptions = {
  home?: string;
  now?: () => Date;
  progress?: Progress;
  /** Where to find Codex and the caller's toolchains. */
  policy?: Omit<PolicyOptions, "home">;
  preferences?: Partial<Preferences>;
  /** Defaults to the supervising run's deadline, or RUN_DEADLINE_MS after the run was created. */
  deadline?: Date;
  readComments?: (
    repository: ReadyRun["repository"],
    issue: number,
  ) => Promise<IssueComment[]>;
};

const KNOWN = [
  AgentError,
  BriefError,
  IsolationError,
  HandoffError,
  WorkspaceError,
  EligibilityError,
  VerificationError,
  RunStopped,
];

async function readSnapshot(path: string): Promise<IssueSnapshot> {
  const data = JSON.parse(await readFile(path, "utf8")) as IssueSnapshot;
  if (
    typeof data?.title !== "string" ||
    typeof data.url !== "string" ||
    !Array.isArray(data.labels) ||
    !Array.isArray(data.dependencies) ||
    (data.body !== null && typeof data.body !== "string")
  )
    throw new WorkspaceError("The run's issue snapshot is invalid.");
  return data;
}

export async function implementIssue(
  prepared: ReadyRun,
  options: ImplementOptions = {},
): Promise<ImplementationResult> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress;
  const home = await canonical(options.home ?? factoryHome());
  const { runId } = prepared;
  const paths = runPaths(home, runId);
  const deadline =
    options.deadline ??
    currentSupervisor()?.deadline ??
    new Date(Date.parse(prepared.createdAt) + RUN_DEADLINE_MS);
  let step = "preparing the restrictions";
  let rejection: string | null = null;
  // Each step starts only while the run may continue.
  const advance = (next: string) => {
    step = next;
    checkpoint();
  };
  try {
    checkpoint();
    progress?.step("Preparing the restricted environment");
    const policy = await preparePolicy(prepared, { ...options.policy, home });

    advance("reading the issue");
    const issue = await readSnapshot(prepared.issue.snapshot);
    const readComments = options.readComments ?? readIssueComments;
    const comments = await readComments(
      prepared.repository,
      prepared.issue.number,
    );
    const dependencies = [];
    for (const dependency of issue.dependencies) {
      const repository = dependencyRepository(
        prepared.repository.host,
        dependency,
      );
      dependencies.push({
        ...dependency,
        comments: await readComments(repository, dependency.number),
      });
    }
    const discussions = Object.fromEntries(
      dependencies.map((dependency) => [dependency.url, dependency.comments]),
    );
    await writeFile(paths.comments, JSON.stringify({ comments, discussions }), {
      mode: 0o600,
    });
    advance("listing existing branches");
    const occupied = await existingBranches(prepared);
    const earlier = await earlierBranches(home, prepared);
    advance("building the brief");
    const prompt = buildBrief({
      repository: prepared.repository.nameWithOwner,
      issue,
      comments,
      dependencies,
      occupied,
      earlier,
      deadline,
      now: now(),
    });
    await writeFile(join(paths.directory, "brief.md"), prompt, { mode: 0o600 });

    advance("running Codex");
    progress?.step(
      "Confirming the ChatGPT sign-in and sandbox restrictions, then starting Codex",
    );
    const { result, record: session } = await runAgent(runId, policy, {
      prompt,
      schema: HANDOFF_SCHEMA,
      home,
      now,
      deadline,
      ...(options.preferences ? { preferences: options.preferences } : {}),
      onEvent: (event) => progress?.event(event),
    });

    advance("validating the agent's result");
    progress?.step("Validating the agent's result");
    const handoff = parseHandoff(result);
    if (handoff.outcome === "question") {
      const observedCommands = session.commands;
      // A question with no observed investigation is not a product decision, whatever evidence it claims (#38).
      if (observedCommands === 0) {
        throw new HandoffError(
          `The agent returned a question without running any command, so it is not treated as a product decision. It asked: "${handoff.question}" Resubmit with --restart for a fresh attempt.`,
        );
      }
      const latest = await loadRun(runId, { home });
      if (latest.state !== "ready")
        throw new WorkspaceError(
          `Run ${runId} changed state while Codex was working.`,
        );
      checkpoint();
      const run = await saveRun<ClarificationRun>(
        home,
        {
          ...latest,
          state: "needs-clarification",
          question: handoff.question,
          lastCompletedStep: "agent asked a question",
        },
        now,
      );
      checkpoint();
      return { ...handoff, run, record: paths.record, observedCommands };
    }

    advance("committing the candidate");
    progress?.step(
      `Checking the proposed files and committing them on ${handoff.branch}`,
    );
    await commitHandoff(runId, handoff, policy, { home, now, deadline });

    advance("verifying the candidate");
    progress?.step("Verifying the candidate independently in clean copies");
    const verifyOptions = {
      home,
      now,
      deadline,
      ...(progress ? { progress } : {}),
      policy: { ...options.policy, codex: policy.codex },
    };
    const verification = await verifyCandidate(runId, handoff, verifyOptions);
    checkpoint();
    const run = await candidateRun(runId, home);
    if (verification.outcome === "verified" || run.state !== "ready") {
      return {
        outcome: "candidate",
        run,
        record: paths.record,
        handoff,
        verification,
        correction: null,
      };
    }
    rejection = `Independent verification rejected the candidate: ${verification.reasons[0]}`;
    return await correctCandidate(
      run,
      { handoff, rejected: verification },
      {
        rejection,
        policy,
        verifyOptions,
        advance,
      },
    );
  } catch (error) {
    const known = KNOWN.some((type) => error instanceof type);
    const message = known
      ? (error as Error).message
      : "The run stopped unexpectedly.";
    // A failed correction still reports why the candidate needed one.
    const failure = stepFailure(
      step,
      error,
      rejection && !stopOf(error)
        ? `${rejection} The correction failed: ${message}`
        : message,
    );
    let latest: RunRecord | null = await loadRun(runId, { home }).catch(
      () => null,
    );
    // A handoff that fails after creating its branch has already recorded the failure.
    if (latest?.state === "needs-clarification" && failure.stoppedBy) {
      // A stop during the final write supersedes the question. Failed records cannot carry it.
      const { question, ...details } = latest;
      latest = { ...details, state: "ready" };
    }
    if (
      latest?.state === "failed" &&
      rejection &&
      !latest.failure.stoppedBy &&
      !failure.stoppedBy
    ) {
      // commitRevision has already recorded the precise Git step. Keep it and add the rejection.
      latest = await saveRun(
        home,
        { ...latest, failure: { ...latest.failure, reason: failure.reason } },
        now,
      ).catch(() => latest);
    } else if (latest?.state === "ready") {
      latest = await saveRun(
        home,
        { ...latest, state: "failed", failure } as RunRecord,
        now,
      ).catch(() => latest);
    }
    throw new ImplementationError(
      failure.reason,
      runId,
      paths.record,
      latest?.state === "failed" ? latest.failure.step : step,
      latest?.lastCompletedStep ?? prepared.lastCompletedStep,
      prepared.workspace.path,
      (latest?.correction?.agent ?? latest?.agent)?.diagnosticsFile,
      { cause: error },
    );
  }
}

async function candidateRun(runId: string, home: string) {
  const run = await loadRun(runId, { home });
  if (run.state !== "ready" && run.state !== "failed")
    throw new WorkspaceError(`Run ${runId} changed state during verification.`);
  return run;
}

type CorrectionContext = {
  rejection: string;
  policy: ExecutionPolicy;
  verifyOptions: VerifyOptions & {
    home: string;
    now: () => Date;
    deadline: Date;
  };
  advance: (step: string) => void;
};

async function correctCandidate(
  run: ReadyRun,
  correction: Correction,
  context: CorrectionContext,
): Promise<ImplementationResult> {
  const { handoff, rejected: verification } = correction;
  const { rejection, policy, verifyOptions, advance } = context;
  const { home, now, deadline, progress } = verifyOptions;
  const { runId } = run;
  const { record } = runPaths(home, runId);
  const sessionId = run.agent?.sessionId;
  if (!sessionId || !SESSION_ID.test(sessionId) || run.correction) {
    const reason = run.correction
      ? "The run's one correction was already used."
      : "No correction was attempted: the agent's Codex session was not recorded.";
    const failed = await saveRun<FailedRun>(
      home,
      {
        ...run,
        state: "failed",
        failure: {
          step: "verifying the candidate",
          reason: `${rejection} ${reason}`,
        },
      },
      now,
    );
    return {
      outcome: "candidate",
      run: failed,
      record,
      handoff,
      verification,
      correction: null,
    };
  }
  if (now() >= deadline)
    throw new RunStopped(
      "deadline",
      `${rejection} The run's deadline passed before a correction could start. The workspace is preserved.`,
    );

  advance("requesting a correction");
  progress?.step(
    "Verification rejected the candidate: returning the evidence to the same Codex session for one correction",
  );
  const feedback = correctionPrompt(
    run,
    handoff,
    verification,
    deadline,
    now(),
  );
  const correctionDirectory = agentDirectory(home, runId, true);
  await mkdir(correctionDirectory, { recursive: true, mode: 0o700 });
  const feedbackFile = join(correctionDirectory, "feedback.md");
  await writeFile(feedbackFile, feedback, { mode: 0o600, flag: "wx" });
  checkpoint();
  const requested = await saveRun<ReadyRun>(
    home,
    {
      ...run,
      correction: {
        sessionId,
        rejected: {
          candidate: verification.candidate,
          attempt: verification.attempt,
        },
        requestedAt: now().toISOString(),
        feedbackFile,
        agent: null,
      },
      lastCompletedStep: "requested a correction",
    },
    now,
  );
  await showCandidate(requested, policy.gitView);

  advance("running the Codex correction");
  const corrected = await runAgent(runId, policy, {
    prompt: feedback,
    schema: HANDOFF_SCHEMA,
    home,
    now,
    deadline,
    resume: sessionId,
    onEvent: (event) => progress?.event(event),
  });

  advance("validating the correction");
  progress?.step("Validating the agent's correction");
  const latest = await loadRun(runId, { home });
  if (latest.state !== "ready")
    throw new WorkspaceError(
      `Run ${runId} changed state while Codex was correcting it.`,
    );
  const revised = await correctionRevision(
    latest,
    handoff,
    parseHandoff(corrected.result),
  );

  advance("committing the correction");
  progress?.step(`Committing the correction on ${handoff.branch}`);
  await commitRevision(runId, revised.revision, policy, {
    home,
    now,
    deadline,
  });

  advance("verifying the corrected candidate");
  progress?.step(
    "Verifying the corrected candidate independently in clean copies",
  );
  const final = await verifyCandidate(runId, revised.handoff, verifyOptions);
  checkpoint();
  const verified = await candidateRun(runId, home);
  const result = {
    outcome: "candidate",
    record,
    handoff: revised.handoff,
    verification: final,
    correction,
  } as const;
  if (final.outcome === "verified" || verified.state === "failed")
    return { ...result, run: verified };

  const reason = `Independent verification rejected the corrected candidate: ${final.reasons[0]} The run's one correction is used, so the work stops here.`;
  const failed = await saveRun<FailedRun>(
    home,
    {
      ...verified,
      state: "failed",
      failure: { step: "verifying the corrected candidate", reason },
    },
    now,
  );
  return { ...result, run: failed };
}
