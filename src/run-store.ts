import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EligibleIssue } from "./eligibility";
import { printable } from "./printable";
import { RunStopped, type StopReason } from "./supervisor";

export class WorkspaceError extends Error {
  constructor(message: string, readonly runId?: string, readonly recordPath?: string, options?: ErrorOptions) { super(message, options); }
}
export class ExistingWorkError extends Error {}

type Base = { remote: string; branch: string; commit: string; ref: string };

/** What the factory observed about the Codex session. The session ID is Codex's, not the run's. */
export type AgentRecord = {
  sessionId: string | null;
  codexVersion: string;
  /** Preferences carried over from the user's Codex configuration, and the values Codex reported using. */
  requested: { model: string | null; effort: string | null };
  effective: { model: string | null; effort: string | null } | null;
  startedAt: string;
  finishedAt: string;
  exit: { status: number | null; signal: string | null; timedOut: boolean };
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null;
  /** A factory-written reason when the session produced no usable result. */
  failure: string | null;
  /** Sanitized event stream and the structured result, inside the run directory. */
  eventsFile: string;
  resultFile: string | null;
};

/** The local commit the factory created from the agent's proposal. */
export type Candidate = { branch: string; commit: string; files: string[] };

/**
 * The factory's latest verification of the candidate. It applies only to `candidate`, the exact
 * commit it observed; committing anything else discards it. Details are in `file`.
 */
export type VerificationSummary = { attempt: number; candidate: string; outcome: "verified" | "rejected"; file: string };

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
  verification?: VerificationSummary | null;
};

export type ReadyRun = RunDetails & { state: "ready"; base: Base; failure: null };
type PreparingRun = RunDetails & { state: "preparing"; base: Base | null; failure: null };
/** The agent stopped on an unresolved product decision. Its workspace and any edits are kept. */
export type ClarificationRun = RunDetails & { state: "needs-clarification"; base: Base; failure: null; question: string };
/**
 * Why a run stopped. A stop by Ctrl+C, the deadline or exhausted quota names its cause and any
 * remote effects that may or may not have happened.
 */
export type Failure = { step: string; reason: string; stoppedBy?: StopReason; uncertainRemoteEffects?: string[] };
export type FailedRun = RunDetails & { state: "failed"; base: Base | null; failure: Failure };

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
export type PublishedRun = RunDetails & { state: "published"; base: Base; failure: null; publication: Publication };
export type RunRecord = PreparingRun | ReadyRun | ClarificationRun | FailedRun | PublishedRun;
export type RunState = RunRecord["state"];

const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

export function storageError(error: unknown): Error {
  if (error instanceof WorkspaceError || error instanceof ExistingWorkError || error instanceof RunStopped) return error;
  return new WorkspaceError("Cannot access factory storage. Check ONE_PIECE_HOME, permissions and available space.");
}

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Runs, claims and worktrees live here, outside every checkout. */
export function factoryHome(): string {
  const configured = process.env.ONE_PIECE_HOME;
  if (configured === undefined || configured === "") return join(homedir(), ".one-piece");
  if (!isAbsolute(configured)) throw new WorkspaceError("ONE_PIECE_HOME must be an absolute path.");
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
      if (!hasCode(error, "ENOENT") || dirname(current) === current) throw error;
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
  if (!/^[a-z0-9_.-]+$/.test(lower) || lower === "." || lower === "..") throw new WorkspaceError("Repository identity contains unsupported characters.");
  return lower;
}

function claimPath(home: string, repository: EligibleIssue["repository"], issue: number): string {
  const [owner = "", name = ""] = repository.nameWithOwner.split("/");
  return join(home, "claims", segment(repository.host), segment(owner), segment(name), `${issue}.json`);
}

export function runPaths(home: string, runId: string) {
  if (!RUN_ID.test(runId)) throw new WorkspaceError("Invalid run ID.");
  const directory = join(home, "runs", runId);
  return { directory, record: join(directory, "run.json"), snapshot: join(directory, "issue.json"), comments: join(directory, "comments.json") };
}

export function verificationFile(home: string, runId: string, attempt: number) {
  return join(runPaths(home, runId).directory, "verification", `${attempt}.json`);
}

function workspacePath(home: string, nameWithOwner: string, issue: number, runId: string) {
  const [, name = ""] = nameWithOwner.split("/");
  return join(home, "worktrees", `${segment(name)}-${issue}-${runId}`);
}

async function prepareStorage(home: string, checkout: string, issue: EligibleIssue) {
  const claimDirectory = dirname(claimPath(home, issue.repository, issue.number));
  for (const path of [home, join(home, "runs"), join(home, "worktrees"), claimDirectory]) {
    const target = await canonical(path);
    if (inside(checkout, target)) throw new WorkspaceError("Factory storage is inside the checkout. Set ONE_PIECE_HOME outside it.");
    if (target !== path) throw new WorkspaceError("Factory storage directories must not be symlinks.");
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function writeJSON(path: string, value: unknown) {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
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
  return object(value) && text(value.remote) && !value.remote.startsWith("-") && text(value.branch)
    && text(value.commit) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit)
    && value.ref === `refs/one-piece/runs/${runId}/base`;
}

function isAgent(value: unknown, directory: string): value is AgentRecord {
  if (!object(value)) return false;
  const { exit, usage } = value;
  const nullableText = (field: unknown) => field === null || text(field);
  const count = (field: unknown) => typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
  const timestamp = (field: unknown) => text(field) && Number.isFinite(Date.parse(field));
  const preferences = (field: unknown) => object(field) && nullableText(field.model) && nullableText(field.effort);
  return nullableText(value.sessionId) && text(value.codexVersion)
    && preferences(value.requested) && (value.effective === null || preferences(value.effective))
    && timestamp(value.startedAt) && timestamp(value.finishedAt)
    && object(exit) && (exit.status === null || count(exit.status)) && nullableText(exit.signal)
    && typeof exit.timedOut === "boolean" && (exit.status === null || exit.signal === null)
    && (usage === null || (object(usage) && count(usage.inputTokens) && count(usage.cachedInputTokens) && count(usage.outputTokens)))
    && nullableText(value.failure) && value.eventsFile === join(directory, "agent", "events.jsonl")
    && (value.resultFile === null || value.resultFile === join(directory, "agent", "result.json"));
}

function isFailure(value: unknown): value is Failure {
  return object(value) && text(value.step) && text(value.reason)
    && (value.stoppedBy === undefined || ["interrupted", "deadline", "quota"].includes(value.stoppedBy as string))
    && (value.uncertainRemoteEffects === undefined || (Array.isArray(value.uncertainRemoteEffects) && value.uncertainRemoteEffects.every(text)));
}

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function isPublication(value: unknown, candidate: unknown): value is Publication {
  if (!object(value) || !object(candidate) || !object(value.pullRequest)) return false;
  const { pullRequest } = value;
  return value.branch === candidate.branch && value.commit === candidate.commit
    && typeof pullRequest.number === "number" && Number.isSafeInteger(pullRequest.number) && pullRequest.number > 0 && text(pullRequest.url)
    && text(value.testedBase) && COMMIT.test(value.testedBase) && text(value.currentBase) && COMMIT.test(value.currentBase)
    && typeof value.attribution === "boolean" && text(value.publishedAt) && typeof value.workspaceRemoved === "boolean";
}

function isRun(value: unknown, home: string, runId: string): value is RunRecord {
  if (!object(value) || value.schema !== 1 || value.runId !== runId) return false;
  const { repository, issue, workspace, base, failure, state } = value;
  if (!text(value.createdAt) || !text(value.updatedAt) || !text(value.lastCompletedStep)
    || !text(value.checkout) || !isAbsolute(value.checkout)) return false;
  if (!object(repository) || !text(repository.host) || !text(repository.nameWithOwner) || !text(repository.url)) return false;
  if (!object(issue) || typeof issue.number !== "number" || !Number.isSafeInteger(issue.number) || issue.number <= 0
    || !text(issue.url) || !text(issue.title) || issue.snapshot !== runPaths(home, runId).snapshot) return false;
  if (!object(workspace) || (workspace.branch !== null && !text(workspace.branch))
    || workspace.path !== workspacePath(home, repository.nameWithOwner, issue.number, runId)) return false;
  if (base !== null && !isBase(base, runId)) return false;
  if (value.agent !== undefined && value.agent !== null && !isAgent(value.agent, runPaths(home, runId).directory)) return false;
  const { candidate } = value;
  if (candidate !== undefined && candidate !== null && (!object(candidate) || candidate.branch !== workspace.branch
    || !text(candidate.commit) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.commit)
    || !Array.isArray(candidate.files) || !candidate.files.every(text))) return false;
  const { verification } = value;
  if (verification !== undefined && verification !== null && (!object(verification) || !object(candidate)
    || verification.candidate !== candidate.commit || !["verified", "rejected"].includes(verification.outcome as string)
    || typeof verification.attempt !== "number" || !Number.isSafeInteger(verification.attempt) || verification.attempt <= 0
    || verification.file !== verificationFile(home, runId, verification.attempt))) return false;
  if (value.question !== undefined && state !== "needs-clarification") return false;
  if (value.publication !== undefined && state !== "published") return false;
  if (state === "published") {
    return failure === null && base !== null && verification?.outcome === "verified" && isPublication(value.publication, candidate)
      && (value.publication as Publication).testedBase === (base as Base).commit;
  }
  if (state === "ready") return failure === null && base !== null;
  if (state === "needs-clarification") return failure === null && base !== null && workspace.branch === null && text(value.question);
  // A run can fail after its branch was created, for example when a hook rejects the commit.
  if (state === "failed") return isFailure(failure) && (workspace.branch === null || base !== null);
  return state === "preparing" && failure === null && workspace.branch === null;
}

export async function loadRun(runId: string, options: { home?: string } = {}): Promise<RunRecord> {
  try {
    const home = await canonical(options.home ?? factoryHome());
    const { record } = runPaths(home, runId);
    const data: unknown = JSON.parse(await readFile(record, "utf8"));
    if (isRun(data, home, runId)) return data;
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
  }
  throw new WorkspaceError("Cannot read a valid run record. Check the run ID and factory storage.");
}

export async function saveRun<T extends RunRecord>(home: string, run: T, now: () => Date): Promise<T> {
  const updated = { ...run, updatedAt: now().toISOString() };
  await writeJSON(runPaths(home, run.runId).record, updated);
  return updated;
}

function makeRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

async function describeExistingWork(home: string, path: string, issueURL: string): Promise<ExistingWorkError> {
  try {
    const claim: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!object(claim) || !text(claim.runId)) throw new WorkspaceError("Invalid issue claim.");
    const run = await loadRun(claim.runId, { home });
    const branch = run.workspace.branch ? `, branch ${run.workspace.branch}` : "";
    const where = existsSync(run.workspace.path) ? `workspace ${run.workspace.path}${branch}` : "no workspace";
    const waiting = run.state === "needs-clarification" ? ` The agent asked: ${printable(run.question)}`
      : run.state === "published" ? ` Draft pull request: ${run.publication.pullRequest.url}` : "";
    return new ExistingWorkError(`Existing work for ${issueURL}: run ${run.runId} (${run.state}, started ${run.createdAt}), ${where}. Run record: ${runPaths(home, run.runId).record}.${waiting}`);
  } catch {
    return new ExistingWorkError(`Existing work for ${issueURL} is recorded in ${path}, but its run record cannot be read. Inspect it before resubmitting.`);
  }
}

/** Atomically claims the repository and issue: link() fails if another submission already holds the claim. */
async function claimIssue(home: string, run: RunRecord): Promise<string> {
  const path = claimPath(home, run.repository, run.issue.number);
  const temporary = `${path}.${run.runId}.tmp`;
  const claim = { runId: run.runId, createdAt: run.createdAt, repository: run.repository.nameWithOwner, issue: run.issue.number };
  await writeFile(temporary, `${JSON.stringify(claim)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await link(temporary, path);
    return path;
  } catch (error) {
    if (hasCode(error, "EEXIST")) throw await describeExistingWork(home, path, run.issue.url);
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function releaseClaim(path: string, runId: string) {
  try {
    const claim: unknown = JSON.parse(await readFile(path, "utf8"));
    if (object(claim) && claim.runId === runId) await rm(path);
  } catch { /* A claim that is missing or belongs to another run is left alone. */ }
}

export async function startRun(home: string, checkout: string, issue: EligibleIssue, now: () => Date) {
  await prepareStorage(home, checkout, issue);
  const createdAt = now();
  const runId = makeRunId(createdAt);
  const paths = runPaths(home, runId);
  const run: PreparingRun = {
    schema: 1, runId, createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString(),
    state: "preparing", lastCompletedStep: "recorded run",
    repository: issue.repository,
    issue: { number: issue.number, url: issue.url, title: issue.title, snapshot: paths.snapshot },
    checkout, base: null, failure: null,
    workspace: { path: workspacePath(home, issue.repository.nameWithOwner, issue.number, runId), branch: null },
  };
  await mkdir(paths.directory, { mode: 0o700 });
  try {
    await writeJSON(paths.snapshot, issue.snapshot);
    await saveRun(home, run, now);
    const claim = await claimIssue(home, run);
    return { run, claim, record: paths.record };
  } catch (error) {
    // No claim was acquired. Remove only this submission's private directory.
    await rm(paths.directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function withBranchLock(home: string, runId: string, select: (run: ReadyRun) => Promise<ReadyRun>) {
  const { directory, record } = runPaths(home, runId);
  if (await realpath(directory) !== directory) throw new WorkspaceError("Invalid run directory.");
  const lock = join(directory, "branch.lock");
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (hasCode(error, "EEXIST")) throw new WorkspaceError("Branch selection is already in progress.", runId, record);
    throw error;
  }
  try {
    const run = await loadRun(runId, { home });
    if (run.state !== "ready") throw new WorkspaceError(`Run ${runId} is ${run.state}. Only a ready workspace can take a branch.`, runId, record);
    if (run.workspace.branch) throw new WorkspaceError(`Run ${runId} already uses branch ${run.workspace.branch}.`, runId, record);
    if (await realpath(run.workspace.path) !== run.workspace.path) throw new WorkspaceError("Invalid workspace path.");
    return await select(run);
  } finally {
    await rm(lock, { force: true });
  }
}
