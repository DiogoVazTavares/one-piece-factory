// The handoff from agent to factory. The agent proposes a branch name, commit message and the
// files it changed. The factory checks the proposal against the workspace, creates the branch,
// stages exactly those files, runs the repository's commit hooks under the execution policy and
// creates the commit. Only the factory writes Git metadata.
import { constants } from "node:fs";
import { access, copyFile, lstat, open, realpath, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { runCommand } from "./command";
import { runRestricted, type ExecutionPolicy } from "./execution-policy";
import { canonical, factoryHome, loadRun, runPaths, saveRun, WorkspaceError, type ReadyRun, type RunRecord } from "./run-store";
import { factoryGit } from "./factory-git";
import { prepareHookView } from "./git-view";
import { selectBranch } from "./workspace";

export class HandoffError extends Error {}

/** The agent's final response, enforced by `codex exec --output-schema`. */
export const HANDOFF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "summary", "question", "branch", "commit_message", "changed_files"],
  properties: {
    outcome: { type: "string", enum: ["change", "question"], description: "change when files were edited; question when one product decision blocks the work." },
    summary: { type: "string", description: "What was done and how it was checked." },
    question: { type: ["string", "null"], description: "The single blocking question, or null." },
    branch: { type: ["string", "null"], description: "Proposed branch name following the repository's conventions, or null for a question." },
    commit_message: { type: ["string", "null"], description: "Proposed commit message following the repository's conventions, or null for a question." },
    changed_files: {
      type: "array",
      description: "Every file added, modified or deleted in the workspace, relative to its root.",
      items: {
        type: "object", additionalProperties: false, required: ["path", "reason"],
        properties: { path: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
} as const;

export type Handoff =
  | { outcome: "change"; summary: string; branch: string; commitMessage: string; files: { path: string; reason: string }[] }
  | { outcome: "question"; summary: string; question: string };

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** A repository-relative path without traversal, absolute or redundant components. */
function validPath(path: string) {
  return path.length > 0 && !path.includes("\0") && !path.includes("\\") && !path.startsWith("/")
    && posix.normalize(path) === path && !path.endsWith("/") && path !== "." && !path.split("/").includes("..")
    && path.split("/")[0] !== ".git";
}

/** Validates the agent's final response. Anything unexpected rejects the handoff. */
export function parseHandoff(value: unknown): Handoff {
  const data = object(value);
  const text = (field: unknown) => typeof field === "string" && field.trim().length > 0;
  if (!data || !text(data.summary) || !Array.isArray(data.changed_files)) throw new HandoffError("The agent's result does not match the handoff format.");
  if (data.outcome === "question") {
    if (!text(data.question)) throw new HandoffError("The agent asked a question without stating it.");
    return { outcome: "question", summary: data.summary as string, question: (data.question as string).trim() };
  }
  if (data.outcome !== "change" || !text(data.branch) || !text(data.commit_message)) {
    throw new HandoffError("The agent's result does not propose a branch and commit message.");
  }
  const files = data.changed_files.map(entry => {
    const file = object(entry);
    if (!file || typeof file.path !== "string" || !validPath(file.path) || !text(file.reason)) {
      throw new HandoffError("The agent proposed an invalid changed file path.");
    }
    return { path: file.path, reason: file.reason as string };
  });
  if (files.length === 0) throw new HandoffError("The agent proposed a change without any changed files.");
  if (new Set(files.map(file => file.path)).size !== files.length) throw new HandoffError("The agent listed a changed file more than once.");
  return { outcome: "change", summary: data.summary as string, branch: data.branch as string, commitMessage: data.commit_message as string, files };
}

function git(cwd: string, args: string[], obstacle: string, env: Record<string, string> = {}) {
  return factoryGit(args, obstacle, 60_000, {
    cwd, env: { LC_ALL: "C", ...env }, fail: message => new HandoffError(message), classify: () => undefined,
  });
}

const nul = (output: string) => output.split("\0").filter(Boolean);

/** Every path that differs from HEAD in the workspace, including untracked files. */
async function workspaceChanges(workspace: string) {
  const entries = nul(await git(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"], "Cannot read the workspace changes."));
  return entries.map(entry => ({ index: entry[0]!, worktree: entry[1]!, path: entry.slice(3) }));
}

const describe = (paths: string[]) => paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");

/** Compares the proposal with the workspace before any Git write. */
async function checkProposal(run: ReadyRun, handoff: Extract<Handoff, { outcome: "change" }>) {
  const workspace = run.workspace.path;
  const head = (await git(workspace, ["rev-parse", "--verify", "HEAD"], "Cannot read the workspace HEAD.")).trim();
  const symbolic = (await git(workspace, ["rev-parse", "--symbolic-full-name", "HEAD"], "Cannot inspect the workspace branch.")).trim() !== "HEAD";
  if (head !== run.base.commit || symbolic) throw new HandoffError("The workspace HEAD moved away from the recorded base commit. Inspect it before retrying.");
  const changes = await workspaceChanges(workspace);
  if (changes.some(change => change.index !== " " && change.index !== "?")) {
    throw new HandoffError("The workspace index changed outside the factory. Inspect it before retrying.");
  }
  const actual = new Set(changes.map(change => change.path));
  const proposed = new Set(handoff.files.map(file => file.path));
  const unexplained = [...actual].filter(path => !proposed.has(path)).sort();
  const missing = [...proposed].filter(path => !actual.has(path)).sort();
  if (unexplained.length > 0) throw new HandoffError(`The workspace has changes the agent did not explain: ${describe(unexplained)}. Nothing was committed.`);
  if (missing.length > 0) throw new HandoffError(`The agent listed files that did not change: ${describe(missing)}. Nothing was committed.`);
}

async function executable(path: string) {
  return access(path, constants.X_OK).then(() => true, () => false);
}

/**
 * Runs the repository's pre-commit and commit-msg hooks under the execution policy, as Git would
 * before committing. Returns the message after any hook edits.
 */
async function runHooks(run: ReadyRun, policy: ExecutionPolicy, message: string) {
  const workspace = run.workspace.path;
  // Resolve the repository's own hooks directory, honouring core.hooksPath; factory Git
  // commands otherwise disable hooks.
  const [common, hooks] = (await runCommand(["git", "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "hooks"], "Cannot locate the repository hooks.", 30_000, {
    cwd: workspace, localOnly: true, env: { LC_ALL: "C" }, fail: message => new HandoffError(message), classify: () => undefined,
  })).trimEnd().split("\n");
  if (!common || !hooks) throw new HandoffError("Cannot locate the repository hooks.");
  const messageFile = join(policy.tmp, "COMMIT_EDITMSG");
  // This directory is writable by the agent. Create exclusively and never
  // reopen by name, even after a hook reports success.
  const file = await open(messageFile, "wx+", 0o600).catch(() => {
    throw new HandoffError("Cannot safely create the hook message. Nothing was committed.");
  });
  try {
    await file.writeFile(message);
    const original = await file.stat();
    for (const [name, args] of [["pre-commit", []], ["commit-msg", [messageFile]]] as const) {
      let hook = join(hooks, name);
      if (!await executable(hook)) continue;
      // Default hooks live in private Git metadata. Copy only the regular
      // executable into the factory-owned view, never a link or its target.
      if (hooks === join(common, "hooks")) {
        if (await realpath(hook) !== hook || !(await lstat(hook)).isFile()) {
          throw new HandoffError("The installed Git hook must be a regular file.");
        }
        const copy = join(policy.gitView, name);
        await copyFile(hook, copy, constants.COPYFILE_EXCL);
        hook = copy;
      }
      const outcome = await runRestricted(policy, [hook, ...args], { timeoutMs: 5 * 60_000, env: { GIT_EDITOR: ":" } });
      if (outcome.timedOut) throw new HandoffError(`The repository's ${name} hook timed out. Nothing was committed.`);
      if (outcome.status !== 0) throw new HandoffError(`The repository's ${name} hook rejected the commit (exit ${outcome.status ?? outcome.signal}). Nothing was committed.`);
      const current = await lstat(messageFile).catch(() => null);
      if (!current?.isFile() || original.dev !== current.dev || original.ino !== current.ino || current.nlink !== 1) {
        throw new HandoffError("A hook replaced the commit message file. Nothing was committed.");
      }
    }
    const { size } = await file.stat();
    if (size > 1024 * 1024) throw new HandoffError("The commit message exceeds 1 MiB.");
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, 0);
    if (bytesRead !== size) throw new HandoffError("The commit message changed while being read.");
    return buffer.toString("utf8");
  } finally {
    await file.close();
    await rm(messageFile, { force: true });
  }
}

export type CommitOptions = { home?: string; now?: () => Date };

/**
 * Turns an accepted proposal into a local commit on a new branch and records the branch and
 * commit ID with the run. Nothing is overwritten and the workspace keeps its edits. A proposal
 * rejected before the branch exists (unexplained or missing files, an invalid or colliding
 * branch) leaves the run ready for a corrected proposal. A failure after that, such as a hook
 * rejecting the commit, marks the run failed.
 */
export async function commitHandoff(runId: string, handoff: Handoff, policy: ExecutionPolicy, options: CommitOptions = {}) {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const { directory } = runPaths(home, runId);
  if (handoff.outcome !== "change") throw new HandoffError("The agent asked a question instead of proposing a change.");
  const loaded = await loadRun(runId, { home });
  if (loaded.state !== "ready" || loaded.workspace.branch !== null) throw new HandoffError(`Run ${runId} cannot take a commit in its current state.`);
  if (loaded.workspace.path !== policy.workspace) throw new HandoffError("The execution policy belongs to another workspace.");
  await checkProposal(loaded, handoff);
  let run = await selectBranch(runId, handoff.branch, options);

  let step = "staging the proposed files";
  try {
    const workspace = run.workspace.path;
    const files = handoff.files.map(file => file.path).sort();

    const pathspec = join(directory, "pathspec");
    await writeFile(pathspec, files.join("\0"), { mode: 0o600 });
    try {
      await git(workspace, ["add", "--all", `--pathspec-from-file=${pathspec}`, "--pathspec-file-nul"], "Cannot stage the proposed files.", { GIT_LITERAL_PATHSPECS: "1" });
    } finally {
      await rm(pathspec, { force: true });
    }
    const staged = nul(await git(workspace, ["diff", "--cached", "--name-only", "-z", "--no-renames"], "Cannot read the staged files.")).sort();
    if (staged.join("\0") !== files.join("\0")) throw new HandoffError("The staged files differ from the proposal. Nothing was committed.");

    step = "running the repository's commit hooks";
    await prepareHookView(run, policy.gitView);
    const message = await runHooks(run, policy, handoff.commitMessage);

    step = "creating the commit";
    const messageFile = join(directory, "commit-message");
    await writeFile(messageFile, message, { mode: 0o600 });
    try {
      await git(workspace, ["commit", "--no-verify", "--quiet", "--cleanup=strip", "-F", messageFile], "Cannot create the commit. Check your Git identity and signing configuration.");
    } finally {
      await rm(messageFile, { force: true });
    }
    const commit = (await git(workspace, ["rev-parse", "--verify", "HEAD"], "Cannot read the new commit.")).trim();
    const parent = (await git(workspace, ["rev-parse", "--verify", "HEAD^"], "Cannot read the new commit's parent.")).trim();
    const committed = nul(await git(workspace, ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", "--no-renames", "HEAD"], "Cannot inspect the new commit.")).sort();
    if (parent !== run.base.commit || committed.join("\0") !== files.join("\0")) throw new HandoffError("The new commit does not match the proposal.");
    if ((await workspaceChanges(workspace)).length > 0) throw new HandoffError("The workspace changed while the factory was committing.");

    run = await loadRun(runId, { home }) as ReadyRun;
    return await saveRun<ReadyRun>(home, { ...run, candidate: { branch: handoff.branch, commit, files }, lastCompletedStep: "committed candidate" }, now);
  } catch (error) {
    const reason = error instanceof HandoffError || error instanceof WorkspaceError ? error.message : "The handoff failed unexpectedly.";
    const latest = await loadRun(runId, { home }).catch(() => null);
    if (latest) await saveRun(home, { ...latest, state: "failed", failure: { step, reason } } as RunRecord, now).catch(() => undefined);
    throw error instanceof HandoffError || error instanceof WorkspaceError ? error : new HandoffError(reason);
  }
}
