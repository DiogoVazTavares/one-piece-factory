import { randomBytes } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { EligibleIssue } from "./eligibility.ts";
import {
  currentOwner,
  ownerAlive,
  type Inspection,
  type Owner,
} from "./liveness.ts";
import { printable } from "./printable.ts";
import { RUN_DEADLINE_MS, RunStopped, type StopReason } from "./supervisor.ts";

export class WorkspaceError extends Error {
  readonly runId: string | undefined;
  readonly recordPath: string | undefined;

  constructor(
    message: string,
    runId?: string,
    recordPath?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.runId = runId;
    this.recordPath = recordPath;
  }
}
export class ExistingWorkError extends Error {}

/** A run whose owner cannot be checked counts as active until shortly after its deadline. */
const DEADLINE_GRACE_MS = 5 * 60_000;

type Base = { remote: string; branch: string; commit: string; ref: string };

/** What the factory observed about the Codex session. The session ID is Codex's, not the run's. */
export type AgentRecord = {
  sessionId: string | null;
  codexVersion: string;
  /** Preferences requested from configuration and per-run overrides, and the values Codex reported using. */
  requested: { model: string | null; effort: string | null };
  effective: { model: string | null; effort: string | null } | null;
  startedAt: string;
  finishedAt: string;
  exit: { status: number | null; signal: string | null; timedOut: boolean };
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  } | null;
  /** Command executions the factory saw complete in the event stream. Older records have none. */
  commands?: number;
  /** A factory-written reason when the session produced no usable result. */
  failure: string | null;
  /** Sanitized event stream and the structured result, inside the run directory. */
  eventsFile: string;
  /** Private stderr for a failed startup, when available. */
  diagnosticsFile?: string;
  resultFile: string | null;
};

/** The local commit the factory created from the agent's proposal. */
export type Candidate = { branch: string; commit: string; files: string[] };

/**
 * The factory's latest verification of the candidate. It applies only to `candidate`, the exact
 * commit it observed; committing anything else discards it. Details are in `file`.
 */
export type VerificationSummary = {
  attempt: number;
  candidate: string;
  outcome: "verified" | "rejected";
  file: string;
};

/**
 * The run's one correction: the rejected verification returned to the recorded Codex session.
 * Its presence means the opportunity was used, so no further repair cycle starts.
 */
export type CorrectionRecord = {
  sessionId: string;
  /** The candidate commit and verification attempt the agent was asked to correct. */
  rejected: { candidate: string; attempt: number };
  requestedAt: string;
  /** The factory's feedback, as sent to the session. */
  feedbackFile: string;
  agent: AgentRecord | null;
};

type RunDetails = {
  schema: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  lastCompletedStep: string;
  repository: EligibleIssue["repository"];
  issue: { number: number; url: string; title: string; snapshot: string };
  checkout: string;
  workspace: { path: string; branch: string | null };
  agent?: AgentRecord | null;
  candidate?: Candidate | null;
  /** The process carrying the run. Older records have none. */
  owner?: Owner | null;
  /** The unsuccessful attempt this run restarted, if any. That attempt is left untouched. */
  restartOf?: string | null;
  verification?: VerificationSummary | null;
  correction?: CorrectionRecord | null;
};

export type ReadyRun = RunDetails & {
  state: "ready";
  base: Base;
  failure: null;
};
type PreparingRun = RunDetails & {
  state: "preparing";
  base: Base | null;
  failure: null;
};
/** The agent stopped on an unresolved product decision. Its workspace and any edits are kept. */
export type ClarificationRun = RunDetails & {
  state: "needs-clarification";
  base: Base;
  failure: null;
  question: string;
};
/**
 * Why a run stopped. A stop by Ctrl+C, the deadline or exhausted quota names its cause and any
 * remote effects that may or may not have happened.
 */
export type Failure = {
  step: string;
  reason: string;
  stoppedBy?: StopReason;
  uncertainRemoteEffects?: string[];
};
export type FailedRun = RunDetails & {
  state: "failed";
  base: Base | null;
  failure: Failure;
};

/** What the factory confirmed on GitHub after pushing the verified commit. */
export type Publication = {
  branch: string;
  /** The verified commit, which the remote branch and the pull request head both point at. */
  commit: string;
  pullRequest: { number: number; url: string };
  /** The base the candidate was verified against, and the default branch when it was published. */
  testedBase: string;
  currentBase: string;
  attribution: boolean;
  publishedAt: string;
  /** Whether the factory removed the clean, fully pushed workspace afterwards. */
  workspaceRemoved: boolean;
};
/** The verified commit reached GitHub as one draft pull request. */
export type PublishedRun = RunDetails & {
  state: "published";
  base: Base;
  failure: null;
  publication: Publication;
};
export type RunRecord =
  PreparingRun | ReadyRun | ClarificationRun | FailedRun | PublishedRun;
export type RunState = RunRecord["state"];

const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

export function storageError(error: unknown): Error {
  if (
    error instanceof WorkspaceError ||
    error instanceof ExistingWorkError ||
    error instanceof RunStopped
  )
    return error;
  return new WorkspaceError(
    "Cannot access factory storage. Check ONE_PIECE_HOME, permissions and available space.",
  );
}

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Runs, claims and worktrees live here, outside every checkout. */
export function factoryHome(): string {
  const configured = process.env.ONE_PIECE_HOME;
  if (configured === undefined || configured === "")
    return join(homedir(), ".one-piece");
  if (!isAbsolute(configured))
    throw new WorkspaceError("ONE_PIECE_HOME must be an absolute path.");
  return resolve(configured);
}

/** Resolve the existing prefix before creating any directories. */
export async function canonical(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      return join(await realpath(current), ...missing);
    } catch (error) {
      if (!hasCode(error, "ENOENT") || dirname(current) === current)
        throw error;
      missing.unshift(basename(current));
      current = dirname(current);
    }
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function segment(value: string): string {
  const lower = value.toLowerCase();
  if (!/^[a-z0-9_.-]+$/.test(lower) || lower === "." || lower === "..")
    throw new WorkspaceError(
      "Repository identity contains unsupported characters.",
    );
  return lower;
}

function claimPath(
  home: string,
  repository: EligibleIssue["repository"],
  issue: number,
): string {
  const [owner = "", name = ""] = repository.nameWithOwner.split("/");
  return join(
    home,
    "claims",
    segment(repository.host),
    segment(owner),
    segment(name),
    `${issue}.json`,
  );
}

/** `<issue>.restarts/<run-id>.json` names the attempt that restarted run-id. Each run is restarted at most once. */
function restartsPath(
  home: string,
  repository: EligibleIssue["repository"],
  issue: number,
): string {
  return join(dirname(claimPath(home, repository, issue)), `${issue}.restarts`);
}

export function runPaths(home: string, runId: string) {
  if (!RUN_ID.test(runId)) throw new WorkspaceError("Invalid run ID.");
  const directory = join(home, "runs", runId);
  return {
    directory,
    record: join(directory, "run.json"),
    snapshot: join(directory, "issue.json"),
    comments: join(directory, "comments.json"),
  };
}

export function verificationFile(home: string, runId: string, attempt: number) {
  return join(
    runPaths(home, runId).directory,
    "verification",
    `${attempt}.json`,
  );
}

function workspacePath(
  home: string,
  nameWithOwner: string,
  issue: number,
  runId: string,
) {
  const [, name = ""] = nameWithOwner.split("/");
  return join(home, "worktrees", `${segment(name)}-${issue}-${runId}`);
}

async function prepareStorage(
  home: string,
  checkout: string,
  issue: EligibleIssue,
) {
  const claimDirectory = dirname(
    claimPath(home, issue.repository, issue.number),
  );
  const restarts = restartsPath(home, issue.repository, issue.number);
  for (const path of [
    home,
    join(home, "runs"),
    join(home, "worktrees"),
    claimDirectory,
    restarts,
  ]) {
    const target = await canonical(path);
    if (inside(checkout, target))
      throw new WorkspaceError(
        "Factory storage is inside the checkout. Set ONE_PIECE_HOME outside it.",
      );
    if (target !== path)
      throw new WorkspaceError(
        "Factory storage directories must not be symlinks.",
      );
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function writeJSON(path: string, value: unknown) {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBase(value: unknown, runId: string): value is Base {
  return (
    object(value) &&
    text(value.remote) &&
    !value.remote.startsWith("-") &&
    text(value.branch) &&
    text(value.commit) &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit) &&
    value.ref === `refs/one-piece/runs/${runId}/base`
  );
}

/** Codex session IDs are UUIDs. Anything else could name a different thread. */
export const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a session's events and result are kept: `agent/` for the first turn, `agent/correction/` for the correction. */
export function agentDirectory(
  home: string,
  runId: string,
  correction = false,
) {
  const directory = join(runPaths(home, runId).directory, "agent");
  return correction ? join(directory, "correction") : directory;
}

function isAgent(value: unknown, directory: string): value is AgentRecord {
  if (!object(value)) return false;
  const { exit, usage } = value;
  const nullableText = (field: unknown) => field === null || text(field);
  const count = (field: unknown) =>
    typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
  const timestamp = (field: unknown) =>
    text(field) && Number.isFinite(Date.parse(field));
  const preferences = (field: unknown) =>
    object(field) && nullableText(field.model) && nullableText(field.effort);
  return (
    nullableText(value.sessionId) &&
    text(value.codexVersion) &&
    preferences(value.requested) &&
    (value.effective === null || preferences(value.effective)) &&
    timestamp(value.startedAt) &&
    timestamp(value.finishedAt) &&
    object(exit) &&
    (exit.status === null || count(exit.status)) &&
    nullableText(exit.signal) &&
    typeof exit.timedOut === "boolean" &&
    (exit.status === null || exit.signal === null) &&
    (usage === null ||
      (object(usage) &&
        count(usage.inputTokens) &&
        count(usage.cachedInputTokens) &&
        count(usage.outputTokens))) &&
    (value.commands === undefined || count(value.commands)) &&
    nullableText(value.failure) &&
    value.eventsFile === join(directory, "events.jsonl") &&
    (value.diagnosticsFile === undefined ||
      (value.sessionId === null &&
        value.failure !== null &&
        value.diagnosticsFile === join(directory, "diagnostics.log"))) &&
    (value.resultFile === null ||
      value.resultFile === join(directory, "result.json"))
  );
}

function isFailure(value: unknown): value is Failure {
  return (
    object(value) &&
    text(value.step) &&
    text(value.reason) &&
    (value.stoppedBy === undefined ||
      ["interrupted", "deadline", "quota"].includes(
        value.stoppedBy as string,
      )) &&
    (value.uncertainRemoteEffects === undefined ||
      (Array.isArray(value.uncertainRemoteEffects) &&
        value.uncertainRemoteEffects.every(text)))
  );
}

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function isPublication(
  value: unknown,
  candidate: unknown,
): value is Publication {
  if (!object(value) || !object(candidate) || !object(value.pullRequest))
    return false;
  const { pullRequest } = value;
  return (
    value.branch === candidate.branch &&
    value.commit === candidate.commit &&
    typeof pullRequest.number === "number" &&
    Number.isSafeInteger(pullRequest.number) &&
    pullRequest.number > 0 &&
    text(pullRequest.url) &&
    text(value.testedBase) &&
    COMMIT.test(value.testedBase) &&
    text(value.currentBase) &&
    COMMIT.test(value.currentBase) &&
    typeof value.attribution === "boolean" &&
    text(value.publishedAt) &&
    typeof value.workspaceRemoved === "boolean"
  );
}

function isRun(
  value: unknown,
  home: string,
  runId: string,
): value is RunRecord {
  if (!object(value) || value.schema !== 1 || value.runId !== runId)
    return false;
  const { repository, issue, workspace, base, failure, state } = value;
  if (
    !text(value.createdAt) ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !text(value.updatedAt) ||
    !Number.isFinite(Date.parse(value.updatedAt)) ||
    !text(value.lastCompletedStep) ||
    !text(value.checkout) ||
    !isAbsolute(value.checkout)
  )
    return false;
  if (
    !object(repository) ||
    !text(repository.host) ||
    !text(repository.nameWithOwner) ||
    !text(repository.url)
  )
    return false;
  if (
    !object(issue) ||
    typeof issue.number !== "number" ||
    !Number.isSafeInteger(issue.number) ||
    issue.number <= 0 ||
    !text(issue.url) ||
    !text(issue.title) ||
    issue.snapshot !== runPaths(home, runId).snapshot
  )
    return false;
  if (
    !object(workspace) ||
    (workspace.branch !== null && !text(workspace.branch)) ||
    workspace.path !==
      workspacePath(home, repository.nameWithOwner, issue.number, runId)
  )
    return false;
  if (base !== null && !isBase(base, runId)) return false;
  if (
    value.agent !== undefined &&
    value.agent !== null &&
    !isAgent(value.agent, agentDirectory(home, runId))
  )
    return false;
  const { correction } = value;
  if (
    correction !== undefined &&
    correction !== null &&
    (!object(correction) ||
      !text(correction.sessionId) ||
      !SESSION_ID.test(correction.sessionId) ||
      !object(value.agent) ||
      value.agent.sessionId !== correction.sessionId ||
      !object(correction.rejected) ||
      !text(correction.rejected.candidate) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(correction.rejected.candidate) ||
      typeof correction.rejected.attempt !== "number" ||
      !Number.isSafeInteger(correction.rejected.attempt) ||
      correction.rejected.attempt <= 0 ||
      !text(correction.requestedAt) ||
      correction.feedbackFile !==
        join(agentDirectory(home, runId, true), "feedback.md") ||
      (correction.agent !== null &&
        (!isAgent(correction.agent, agentDirectory(home, runId, true)) ||
          (correction.agent.failure === null &&
            correction.agent.sessionId !== correction.sessionId))))
  )
    return false;
  const { candidate } = value;
  if (
    candidate !== undefined &&
    candidate !== null &&
    (!object(candidate) ||
      candidate.branch !== workspace.branch ||
      !text(candidate.commit) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.commit) ||
      !Array.isArray(candidate.files) ||
      !candidate.files.every(text))
  )
    return false;
  const { verification } = value;
  if (
    verification !== undefined &&
    verification !== null &&
    (!object(verification) ||
      !object(candidate) ||
      verification.candidate !== candidate.commit ||
      !["verified", "rejected"].includes(verification.outcome as string) ||
      typeof verification.attempt !== "number" ||
      !Number.isSafeInteger(verification.attempt) ||
      verification.attempt <= 0 ||
      verification.file !== verificationFile(home, runId, verification.attempt))
  )
    return false;
  if (value.question !== undefined && state !== "needs-clarification")
    return false;
  const { owner, restartOf } = value;
  if (
    owner !== undefined &&
    owner !== null &&
    (!object(owner) ||
      typeof owner.pid !== "number" ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      !text(owner.startedAt) ||
      !Number.isFinite(Date.parse(owner.startedAt)))
  )
    return false;
  if (
    restartOf !== undefined &&
    restartOf !== null &&
    (!text(restartOf) || !RUN_ID.test(restartOf) || restartOf === runId)
  )
    return false;
  if (value.publication !== undefined && state !== "published") return false;
  if (state === "published") {
    return (
      failure === null &&
      base !== null &&
      verification?.outcome === "verified" &&
      isPublication(value.publication, candidate) &&
      (value.publication as Publication).testedBase === (base as Base).commit
    );
  }
  if (state === "ready") return failure === null && base !== null;
  if (state === "needs-clarification")
    return (
      failure === null &&
      base !== null &&
      workspace.branch === null &&
      text(value.question)
    );
  // A run can fail after its branch was created, for example when a hook rejects the commit.
  if (state === "failed")
    return isFailure(failure) && (workspace.branch === null || base !== null);
  return state === "preparing" && failure === null && workspace.branch === null;
}

export async function loadRun(
  runId: string,
  options: { home?: string } = {},
): Promise<RunRecord> {
  try {
    const home = await canonical(options.home ?? factoryHome());
    const { record } = runPaths(home, runId);
    const data: unknown = JSON.parse(await readFile(record, "utf8"));
    if (isRun(data, home, runId)) return data;
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
  }
  throw new WorkspaceError(
    "Cannot read a valid run record. Check the run ID and factory storage.",
  );
}

export async function saveRun<T extends RunRecord>(
  home: string,
  run: T,
  now: () => Date,
): Promise<T> {
  const updated = { ...run, updatedAt: now().toISOString() };
  await writeJSON(runPaths(home, run.runId).record, updated);
  return updated;
}

function makeRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

/** A run in progress has a live owner. Without a way to check it, the deadline decides. */
export async function isActive(
  run: RunRecord,
  now: () => Date = () => new Date(),
  inspection: Inspection = {},
): Promise<boolean> {
  if (run.state !== "preparing" && run.state !== "ready") return false;
  const alive = run.owner ? await ownerAlive(run.owner, now, inspection) : null;
  if (alive !== null) return alive;
  return (
    now().getTime() <
    Date.parse(run.createdAt) + RUN_DEADLINE_MS + DEADLINE_GRACE_MS
  );
}

/**
 * States a stopped run may be restarted from. A run that failed, asked a question or was
 * interrupted is unsuccessful. A published run is terminal.
 */
const RESTARTABLE: ReadonlySet<RunState> = new Set([
  "preparing",
  "ready",
  "needs-clarification",
  "failed",
]);

/** A claim or restart marker: a small file naming one run, created atomically with link(). */
type Pointer = { path: string; runId: string };

async function readPointer(path: string): Promise<string | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw new WorkspaceError("Invalid issue claim.");
  }
  if (!object(data) || !text(data.runId) || !RUN_ID.test(data.runId))
    throw new WorkspaceError("Invalid issue claim.");
  return data.runId;
}

/** Creates `path` naming the run unless it exists. Returns false if another submission got there first. */
async function linkPointer(
  path: string,
  value: Record<string, unknown> & { runId: string },
): Promise<boolean> {
  const temporary = `${path}.${value.runId}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  try {
    await link(temporary, path);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

type Attempts = { head: Pointer; runIds: string[] };

/** Follows the issue's claim through its restart markers to the latest attempt, or null if unclaimed. */
async function latestAttempt(
  home: string,
  repository: EligibleIssue["repository"],
  issue: number,
): Promise<Attempts | null> {
  const claim = claimPath(home, repository, issue);
  const root = await readPointer(claim);
  if (!root) return null;
  let head: Pointer = { path: claim, runId: root };
  const seen = new Set([root]);
  const directory = restartsPath(home, repository, issue);
  while (true) {
    const path = join(directory, `${head.runId}.json`);
    const next = await readPointer(path);
    if (!next) return { head, runIds: [...seen] };
    if (seen.has(next))
      throw new WorkspaceError("The issue's restart records form a loop.");
    head = { path, runId: next };
    seen.add(next);
  }
}

type Issue = {
  repository: EligibleIssue["repository"];
  number: number;
  url: string;
};

function locate(home: string, run: RunRecord) {
  const branch = run.workspace.branch ? `, branch ${run.workspace.branch}` : "";
  const where = existsSync(run.workspace.path)
    ? `workspace ${run.workspace.path}${branch}`
    : "no workspace";
  return `run ${run.runId} (${run.state}, started ${run.createdAt}), ${where}. Run record: ${runPaths(home, run.runId).record}.`;
}

async function describeExistingWork(
  home: string,
  issue: Issue,
  now: () => Date,
  restart: boolean,
): Promise<ExistingWorkError> {
  const claim = claimPath(home, issue.repository, issue.number);
  try {
    const attempts = await latestAttempt(home, issue.repository, issue.number);
    if (!attempts) throw new WorkspaceError("The claim disappeared.");
    const run = await loadRun(attempts.head.runId, { home });
    const earlier = attempts.runIds.slice(0, -1);
    const history = earlier.length
      ? ` Earlier attempts: ${earlier.join(", ")}.`
      : "";
    const waiting =
      run.state === "needs-clarification"
        ? ` The agent asked: ${printable(run.question)}`
        : run.state === "published"
          ? ` Draft pull request: ${run.publication.pullRequest.url}`
          : "";
    const next = (await isActive(run, now))
      ? restart
        ? " It is still running, and a restart cannot replace an active run."
        : " It is still running."
      : RESTARTABLE.has(run.state)
        ? " To start a fresh attempt and keep this one, resubmit with --restart."
        : "";
    return new ExistingWorkError(
      `Existing work for ${issue.url}: ${locate(home, run)}${history}${waiting}${next}`,
    );
  } catch {
    return new ExistingWorkError(
      `Existing work for ${issue.url} is recorded in ${claim}, but its run record cannot be read. Inspect it before resubmitting.`,
    );
  }
}

/** Atomically claims the repository and issue: link() fails if another submission already holds the claim. */
async function claimIssue(
  home: string,
  run: RunRecord,
  now: () => Date,
  restart: boolean,
): Promise<string> {
  const path = claimPath(home, run.repository, run.issue.number);
  const claim = {
    runId: run.runId,
    createdAt: run.createdAt,
    repository: run.repository.nameWithOwner,
    issue: run.issue.number,
  };
  if (await linkPointer(path, claim)) return path;
  throw await describeExistingWork(
    home,
    { ...run.issue, repository: run.repository },
    now,
    restart,
  );
}

/** A claim or restart marker is withdrawn by the run it names when that run leaves nothing to protect. */
export async function releaseClaim(path: string, runId: string) {
  try {
    const claim: unknown = JSON.parse(await readFile(path, "utf8"));
    if (object(claim) && claim.runId === runId) await rm(path);
  } catch {
    /* A claim that is missing or belongs to another run is left alone. */
  }
}

/**
 * Makes `run` the next attempt after the issue's latest one, which must have stopped
 * unsuccessfully. The restart marker is created atomically, so of several simultaneous
 * restarts exactly one succeeds. Nothing belonging to the earlier attempt is changed.
 */
async function claimRestart(
  home: string,
  run: PreparingRun,
  now: () => Date,
  restartAt: Date,
) {
  const issue = { ...run.issue, repository: run.repository };
  // An attempt that fails before creating its workspace withdraws its claim; look again.
  for (let round = 0; round < 5; round++) {
    let attempts: Attempts | null;
    let previous: RunRecord;
    try {
      attempts = await latestAttempt(home, run.repository, run.issue.number);
      if (!attempts)
        return { run, claim: await claimIssue(home, run, now, true) };
      previous = await loadRun(attempts.head.runId, { home });
    } catch (error) {
      if (error instanceof ExistingWorkError) throw error;
      throw await describeExistingWork(home, issue, now, true);
    }
    // A faster submission may already have finished while this one was checking GitHub.
    // Only restart work that had stopped before this request began.
    if (
      Date.parse(previous.updatedAt) >= restartAt.getTime() ||
      !RESTARTABLE.has(previous.state) ||
      (await isActive(previous, now))
    ) {
      throw await describeExistingWork(home, issue, now, true);
    }
    // The earlier attempt saves its failure only after withdrawing, so this sees any withdrawal.
    if (
      (await readPointer(attempts.head.path).catch(() => null)) !==
      previous.runId
    )
      continue;

    const restarted = await saveRun(
      home,
      {
        ...run,
        restartOf: previous.runId,
        lastCompletedStep: "recorded restart",
      },
      now,
    );
    const marker = join(
      restartsPath(home, run.repository, run.issue.number),
      `${previous.runId}.json`,
    );
    const pointer = {
      runId: run.runId,
      restartOf: previous.runId,
      createdAt: run.createdAt,
    };
    if (await linkPointer(marker, pointer))
      return { run: restarted, claim: marker };
    throw await describeExistingWork(home, issue, now, true);
  }
  throw new ExistingWorkError(
    `Existing work for ${run.issue.url} kept changing while restarting. Check it, then resubmit.`,
  );
}

export async function startRun(
  home: string,
  checkout: string,
  issue: EligibleIssue,
  now: () => Date,
  restartAt: Date | null,
) {
  await prepareStorage(home, checkout, issue);
  const createdAt = now();
  const runId = makeRunId(createdAt);
  const paths = runPaths(home, runId);
  const run: PreparingRun = {
    schema: 1,
    runId,
    createdAt: createdAt.toISOString(),
    updatedAt: createdAt.toISOString(),
    state: "preparing",
    lastCompletedStep: "recorded run",
    repository: issue.repository,
    issue: {
      number: issue.number,
      url: issue.url,
      title: issue.title,
      snapshot: paths.snapshot,
    },
    checkout,
    base: null,
    failure: null,
    workspace: {
      path: workspacePath(
        home,
        issue.repository.nameWithOwner,
        issue.number,
        runId,
      ),
      branch: null,
    },
    owner: currentOwner(),
    restartOf: null,
  };
  await mkdir(paths.directory, { mode: 0o700 });
  try {
    await writeJSON(paths.snapshot, issue.snapshot);
    await saveRun(home, run, now);
    if (restartAt)
      return {
        ...(await claimRestart(home, run, now, restartAt)),
        record: paths.record,
      };
    const claim = await claimIssue(home, run, now, false);
    return { run, claim, record: paths.record };
  } catch (error) {
    // No claim was acquired. Remove only this submission's private directory.
    await rm(paths.directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
}

/** Use the same claim chain for the brief and for resubmission diagnostics. */
export async function earlierBranches(
  home: string,
  run: RunRecord,
): Promise<string[]> {
  if (!run.restartOf) return [];
  const attempts = await latestAttempt(home, run.repository, run.issue.number);
  if (attempts?.head.runId !== run.runId)
    throw new WorkspaceError("The issue's latest attempt changed.");
  const branches: string[] = [];
  for (const id of attempts.runIds.slice(0, -1).reverse()) {
    const { workspace } = await loadRun(id, { home });
    if (workspace.branch) branches.push(workspace.branch);
  }
  return branches;
}

export async function withBranchLock(
  home: string,
  runId: string,
  select: (run: ReadyRun) => Promise<ReadyRun>,
) {
  const { directory, record } = runPaths(home, runId);
  if ((await realpath(directory)) !== directory)
    throw new WorkspaceError("Invalid run directory.");
  const lock = join(directory, "branch.lock");
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (hasCode(error, "EEXIST"))
      throw new WorkspaceError(
        "Branch selection is already in progress.",
        runId,
        record,
      );
    throw error;
  }
  try {
    const run = await loadRun(runId, { home });
    if (run.state !== "ready")
      throw new WorkspaceError(
        `Run ${runId} is ${run.state}. Only a ready workspace can take a branch.`,
        runId,
        record,
      );
    if (run.workspace.branch)
      throw new WorkspaceError(
        `Run ${runId} already uses branch ${run.workspace.branch}.`,
        runId,
        record,
      );
    if ((await realpath(run.workspace.path)) !== run.workspace.path)
      throw new WorkspaceError("Invalid workspace path.");
    return await select(run);
  } finally {
    await rm(lock, { force: true });
  }
}
