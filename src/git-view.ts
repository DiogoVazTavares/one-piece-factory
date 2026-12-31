// Expose only the pinned commit and (during hooks) the staged tree. A fresh object
// store has no other refs, remotes, alternates, user configuration or history.
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { factoryGit } from "./factory-git.ts";
import { WorkspaceError, type ReadyRun } from "./run-store.ts";

function git(workspace: string, args: string[]) {
  return factoryGit(args, "Cannot prepare the read-only Git view.", 120_000, {
    cwd: workspace,
    localOnly: true,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
    fail: (message) => new WorkspaceError(message),
    classify: () => undefined,
  });
}

/** Copies one object, with no history, from the run's repository into the view. */
async function fetchObject(run: ReadyRun, view: string, object: string) {
  const workspace = run.workspace.path;
  // Fetch by object ID. A local clone would also copy unrelated objects.
  await git(workspace, [
    `--git-dir=${view}`,
    "fetch",
    "--depth=1",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    workspace,
    object,
  ]);
}

async function snapshot(
  run: ReadyRun,
  view: string,
  workTree: string,
  object: string,
) {
  await fetchObject(run, view, object);
  await git(run.workspace.path, [
    `--git-dir=${view}`,
    `--work-tree=${workTree}`,
    "read-tree",
    object,
  ]);
}

/**
 * A bare repository holding only `head` (the base commit by default), with its tree as the
 * index. Sandboxed processes use it through GIT_DIR, so `git status` and `git diff` describe
 * `workTree` against that commit.
 */
export async function createGitView(
  run: ReadyRun,
  directory: string,
  options: { workTree?: string; head?: string } = {},
) {
  const head = options.head ?? run.base.commit;
  const view = await mkdtemp(join(directory, "git-view-"));
  await git(run.workspace.path, [
    "init",
    "--bare",
    "--template=",
    head.length === 64 ? "--object-format=sha256" : "--object-format=sha1",
    view,
  ]);
  await snapshot(run, view, options.workTree ?? run.workspace.path, head);
  await git(run.workspace.path, [
    `--git-dir=${view}`,
    "update-ref",
    "--no-deref",
    "HEAD",
    head,
  ]);
  return view;
}

/** Shows hooks the staged tree on the run's branch, at `parent` (the base by default). */
export async function prepareHookView(
  run: ReadyRun,
  view: string,
  parent = run.base.commit,
) {
  const branch = run.workspace.branch;
  if (!branch) throw new WorkspaceError("A hook requires a selected branch.");
  const workspace = run.workspace.path;
  const tree = (await git(workspace, ["write-tree"])).trim();
  if (parent !== run.base.commit) await fetchObject(run, view, parent);
  await snapshot(run, view, workspace, tree);
  const ref = `refs/heads/${branch}`;
  await git(workspace, [`--git-dir=${view}`, "update-ref", ref, parent]);
  await git(workspace, [`--git-dir=${view}`, "symbolic-ref", "HEAD", ref]);
}

/**
 * Points the view at the committed candidate on the run's branch, so `git status` and `git diff`
 * show the agent only the edits it makes on top of that commit.
 */
export async function showCandidate(run: ReadyRun, view: string) {
  const { candidate } = run;
  if (!candidate || run.workspace.branch !== candidate.branch)
    throw new WorkspaceError("The run has no committed candidate to show.");
  await snapshot(run, view, run.workspace.path, candidate.commit);
  const ref = `refs/heads/${candidate.branch}`;
  await git(run.workspace.path, [
    `--git-dir=${view}`,
    "update-ref",
    ref,
    candidate.commit,
  ]);
  await git(run.workspace.path, [
    `--git-dir=${view}`,
    "symbolic-ref",
    "HEAD",
    ref,
  ]);
}
