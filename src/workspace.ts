// Isolated workspaces and run records. The factory never edits the submitting
// checkout's files, index, HEAD or branches: it fetches into a factory-owned ref
// and adds a detached linked worktree outside the checkout.
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { EligibleIssue } from "./eligibility";
import { readCommand } from "./github-command";

export class WorkspaceError extends Error {
  constructor(message: string, readonly runId?: string, readonly recordPath?: string) { super(message); }
}
export class BranchCollisionError extends WorkspaceError {}
export class ExistingWorkError extends Error {}

export type RunState = "preparing" | "ready" | "failed";

export type RunRecord = {
  schema: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  state: RunState;
  lastCompletedStep: string | null;
  repository: EligibleIssue["repository"];
  issue: { number: number; url: string; title: string; snapshot: string };
  checkout: string;
  base: { remote: string; branch: string; commit: string; ref: string } | null;
  workspace: { path: string; branch: string | null };
  /** Factory-written reasons only; subprocess output is never stored. */
  failure: { step: string; reason: string } | null;
};

export type WorkspaceOptions = { home?: string; cwd?: string; now?: () => Date };

const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
// Repository hooks, background maintenance and locale must not affect factory Git operations.
const GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

function git(cwd: string, args: string[], obstacle: string, timeoutMs = 30_000) {
  return readCommand([...GIT, ...args], obstacle, timeoutMs, { cwd, env: { LC_ALL: "C" }, fail: message => new WorkspaceError(message) });
}

/** Runs, claims and worktrees live here, outside every checkout. */
export function factoryHome(): string {
  const configured = process.env.ONE_PIECE_HOME;
  if (configured === undefined || configured === "") return join(homedir(), ".one-piece");
  if (!isAbsolute(configured)) throw new WorkspaceError("ONE_PIECE_HOME must be an absolute path.");
  return resolve(configured);
}

/** Resolves symlinks in the longest existing prefix so inside-checkout checks see real paths. */
async function canonical(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current) && dirname(current) !== current) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(await realpath(current), ...missing);
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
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

function runPaths(home: string, runId: string) {
  if (!RUN_ID.test(runId)) throw new WorkspaceError("Invalid run ID.");
  const directory = join(home, "runs", runId);
  return { directory, record: join(directory, "run.json"), snapshot: join(directory, "issue.json") };
}

async function writeJSON(path: string, value: unknown) {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

export async function loadRun(runId: string, options: { home?: string } = {}): Promise<RunRecord> {
  const { record } = runPaths(options.home ?? factoryHome(), runId);
  const data = JSON.parse(await readFile(record, "utf8")) as RunRecord;
  if (data.schema !== 1 || data.runId !== runId) throw new WorkspaceError(`Run record ${record} is not a valid run record.`);
  return data;
}

async function saveRun(home: string, run: RunRecord, changes: Partial<RunRecord>, now: () => Date): Promise<RunRecord> {
  Object.assign(run, changes, { updatedAt: now().toISOString() });
  await writeJSON(runPaths(home, run.runId).record, run);
  return run;
}

function makeRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

async function describeExistingWork(home: string, path: string, issueURL: string): Promise<ExistingWorkError> {
  try {
    const { runId } = JSON.parse(await readFile(path, "utf8")) as { runId: string };
    const run = await loadRun(runId, { home });
    const branch = run.workspace.branch ? `, branch ${run.workspace.branch}` : "";
    const where = existsSync(run.workspace.path) ? `workspace ${run.workspace.path}${branch}` : "no workspace";
    return new ExistingWorkError(`Existing work for ${issueURL}: run ${run.runId} (${run.state}, started ${run.createdAt}), ${where}. Run record: ${runPaths(home, run.runId).record}.`);
  } catch {
    return new ExistingWorkError(`Existing work for ${issueURL} is recorded in ${path}, but its run record cannot be read. Inspect it before resubmitting.`);
  }
}

/** Atomically claims the repository and issue: link() fails if another submission already holds the claim. */
async function claimIssue(home: string, run: RunRecord): Promise<string> {
  const path = claimPath(home, run.repository, run.issue.number);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${run.runId}.tmp`;
  const claim = { runId: run.runId, createdAt: run.createdAt, repository: run.repository.nameWithOwner, issue: run.issue.number };
  await writeFile(temporary, `${JSON.stringify(claim)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await link(temporary, path);
    return path;
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") throw await describeExistingWork(home, path, run.issue.url);
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function releaseClaim(path: string, runId: string) {
  try {
    const claim = JSON.parse(await readFile(path, "utf8")) as { runId?: string };
    if (claim.runId === runId) await rm(path);
  } catch { /* A claim that is missing or belongs to another run is left alone. */ }
}

type Remote = { name: string; host: string | null; path: string };

function parseRemoteURL(url: string): { host: string | null; path: string } | null {
  let host: string | null = null;
  let path: string;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      host = parsed.hostname.toLowerCase() || null;
      path = parsed.pathname;
    } catch { return null; }
  } else if (scp) {
    host = scp[1]!.toLowerCase();
    path = scp[2]!;
  } else return null;
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
  return /^[^/]+\/[^/]+$/.test(path) ? { host, path } : null;
}

/** Finds the remote that points at the GitHub repository, as configured (before insteadOf rewriting). */
async function findRemote(checkout: string, repository: EligibleIssue["repository"]): Promise<string> {
  let output = "";
  try {
    output = await git(checkout, ["config", "-z", "--get-regexp", "^remote\\..*\\.url$"], "Cannot read the checkout's Git remotes.");
  } catch (error) {
    // `git config --get-regexp` exits 1 when nothing matches.
    if (!(error instanceof WorkspaceError) || !/status 1\.$/.test(error.message)) throw error;
  }
  const remotes: Remote[] = [];
  for (const entry of output.split("\0").filter(Boolean)) {
    const [key = "", url = ""] = entry.split("\n");
    const parsed = parseRemoteURL(url);
    if (parsed) remotes.push({ name: key.slice("remote.".length, -".url".length), ...parsed });
  }
  const wanted = repository.nameWithOwner.toLowerCase();
  const candidates = remotes.filter(remote => remote.path === wanted);
  const exact = candidates.filter(remote => remote.host === repository.host.toLowerCase());
  const names = [...new Set((exact.length ? exact : candidates).map(remote => remote.name))];
  if (names.length === 1) return names[0]!;
  if (names.length === 0) throw new WorkspaceError(`No Git remote in the checkout points to ${repository.url}. Add one, then resubmit.`);
  throw new WorkspaceError(`Several Git remotes point to ${repository.url} (${names.join(", ")}). Keep one, then resubmit.`);
}

async function defaultBranch(checkout: string, remote: string): Promise<string> {
  const output = await git(checkout, ["ls-remote", "--symref", remote, "HEAD"], `Cannot read the default branch of remote ${remote}.`, 60_000);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output)?.[1];
  const valid = branch && await git(checkout, ["check-ref-format", `refs/heads/${branch}`], "").then(() => true, () => false);
  if (!branch || !valid) throw new WorkspaceError(`Remote ${remote} did not report a valid default branch.`);
  return branch;
}

/**
 * Claims the issue, fetches the remote default branch and adds a detached worktree at
 * that exact commit. A repeat or simultaneous submission throws ExistingWorkError.
 */
export async function prepareWorkspace(issue: EligibleIssue, options: WorkspaceOptions = {}): Promise<RunRecord> {
  const now = options.now ?? (() => new Date());
  const home = await canonical(options.home ?? factoryHome());
  const top = await git(options.cwd ?? process.cwd(), ["rev-parse", "--show-toplevel"], "Run one-piece from a Git checkout (not a bare repository).");
  const checkout = await realpath(top.trim());
  if (contains(checkout, home)) throw new WorkspaceError(`The factory home ${home} is inside the checkout. Set ONE_PIECE_HOME to a directory outside it.`);
  for (const directory of [home, join(home, "runs"), join(home, "worktrees"), join(home, "claims")]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }

  const createdAt = now();
  const runId = makeRunId(createdAt);
  const paths = runPaths(home, runId);
  const [, name = "repository"] = issue.repository.nameWithOwner.split("/");
  const run: RunRecord = {
    schema: 1, runId, createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString(),
    state: "preparing", lastCompletedStep: null,
    repository: issue.repository,
    issue: { number: issue.number, url: issue.url, title: issue.title, snapshot: paths.snapshot },
    checkout, base: null,
    workspace: { path: join(home, "worktrees", `${segment(name)}-${issue.number}-${runId}`), branch: null },
    failure: null,
  };
  await mkdir(paths.directory, { mode: 0o700 });
  await writeJSON(paths.snapshot, issue.snapshot);
  await saveRun(home, run, { lastCompletedStep: "recorded run" }, now);

  let claim: string;
  try {
    claim = await claimIssue(home, run);
  } catch (error) {
    // The losing submission removes only the record it just created.
    await rm(paths.directory, { recursive: true, force: true });
    throw error;
  }
  await saveRun(home, run, { lastCompletedStep: "claimed issue" }, now);

  let step = "finding the repository remote";
  const ref = `refs/one-piece/runs/${runId}/base`;
  let fetched = false;
  try {
    const remote = await findRemote(checkout, issue.repository);
    step = "fetching the remote default branch";
    const branch = await defaultBranch(checkout, remote);
    // A factory-owned ref pins the exact commit. An empty refmap keeps remote-tracking
    // branches unchanged, and FETCH_HEAD is not written.
    await git(checkout, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", remote, `+refs/heads/${branch}:${ref}`],
      `Cannot fetch ${branch} from remote ${remote}.`, 120_000);
    fetched = true;
    const commit = (await git(checkout, ["rev-parse", "--verify", `${ref}^{commit}`], "Cannot resolve the fetched default branch commit.")).trim();
    await saveRun(home, run, { base: { remote, branch, commit, ref }, lastCompletedStep: "fetched default branch" }, now);

    step = "creating the worktree";
    await git(checkout, ["worktree", "add", "--detach", run.workspace.path, commit], "Cannot create the worktree.", 120_000);
    const head = (await git(run.workspace.path, ["rev-parse", "HEAD"], "Cannot read the new worktree.")).trim();
    if (head !== commit) throw new WorkspaceError("The new worktree did not start at the fetched commit.");
    return await saveRun(home, run, { state: "ready", lastCompletedStep: "created worktree" }, now);
  } catch (error) {
    const reason = error instanceof WorkspaceError ? error.message : "Unexpected error.";
    // Without a workspace there is no work to protect, so a later submission may try again.
    if (!existsSync(run.workspace.path)) {
      if (fetched) await git(checkout, ["update-ref", "-d", ref], "Cannot remove the factory base ref.").catch(() => undefined);
      await releaseClaim(claim, runId);
    }
    await saveRun(home, run, { state: "failed", failure: { step, reason } }, now);
    if (error instanceof WorkspaceError) throw new WorkspaceError(error.message, runId, paths.record);
    throw error;
  }
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Creates and checks out a branch in a ready workspace at its current HEAD, carrying any
 * uncommitted workspace changes. Never overwrites an existing local or remote branch.
 */
export async function selectBranch(runId: string, branch: string, options: { home?: string; now?: () => Date } = {}): Promise<RunRecord> {
  const now = options.now ?? (() => new Date());
  const home = await canonical(options.home ?? factoryHome());
  const record = runPaths(home, runId).record;
  const run = await loadRun(runId, { home });
  const fail = (message: string) => new WorkspaceError(message, runId, record);
  if (run.state !== "ready" || !run.base) throw fail(`Run ${runId} is ${run.state}; only a ready workspace can take a branch.`);
  if (run.workspace.branch) throw fail(`Run ${runId} already uses branch ${run.workspace.branch}.`);

  const workspace = run.workspace.path;
  const invalid = fail(`Branch name '${branch}' is not a valid Git branch name.`);
  if (!branch || branch.startsWith("-") || branch.includes("@{") || branch === "HEAD") throw invalid;
  const normalized = (await git(workspace, ["check-ref-format", "--branch", branch], "Invalid branch.").catch(() => null))?.trim();
  if (normalized !== branch) throw invalid;

  const collision = async () => {
    const local = (await git(workspace, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"], "Cannot list local branches."))
      .split("\n").filter(Boolean).find(name => overlaps(name, branch));
    if (local) return `local branch ${local}`;
    const remote = (await git(workspace, ["ls-remote", "--heads", run.base!.remote], `Cannot list branches on remote ${run.base!.remote}.`, 60_000))
      .split("\n").map(line => line.split("\t")[1]?.replace(/^refs\/heads\//, "")).filter((name): name is string => !!name)
      .find(name => overlaps(name, branch));
    return remote ? `branch ${remote} on remote ${run.base!.remote}` : null;
  };
  const occupied = await collision();
  if (occupied) throw new BranchCollisionError(`Branch '${branch}' collides with ${occupied}. Choose another name; nothing was overwritten.`, runId, record);

  try {
    await git(workspace, ["switch", "--no-guess", "--create", branch], `Cannot create branch '${branch}'.`);
  } catch (error) {
    const raced = await collision().catch(() => null);
    if (raced) throw new BranchCollisionError(`Branch '${branch}' collides with ${raced}. Choose another name; nothing was overwritten.`, runId, record);
    throw error;
  }
  const current = (await git(workspace, ["symbolic-ref", "--short", "HEAD"], "Cannot read the workspace branch.")).trim();
  if (current !== branch) throw fail(`The workspace is not on branch '${branch}' after creating it.`);
  return saveRun(home, run, { workspace: { ...run.workspace, branch }, lastCompletedStep: "selected branch" }, now);
}
