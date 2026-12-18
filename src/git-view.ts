// Expose only the pinned base and (during hooks) the staged tree. A fresh object
// store has no other refs, remotes, alternates, user configuration or history.
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { factoryGit } from "./factory-git";
import { WorkspaceError, type ReadyRun } from "./run-store";

function git(workspace: string, args: string[]) {
  return factoryGit(args, "Cannot prepare the read-only Git view.", 120_000, {
    cwd: workspace, localOnly: true,
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", GIT_NO_REPLACE_OBJECTS: "1" },
    fail: message => new WorkspaceError(message), classify: () => undefined,
  });
}

async function snapshot(run: ReadyRun, view: string, object: string) {
  const workspace = run.workspace.path;
  const prefix = [`--git-dir=${view}`, `--work-tree=${workspace}`];
  // Fetch by object ID. A local clone would also copy unrelated objects.
  await git(workspace, [...prefix, "fetch", "--depth=1", "--no-tags", "--no-write-fetch-head",
    "--no-recurse-submodules", workspace, object]);
  await git(workspace, [...prefix, "read-tree", object]);
}

export async function createGitView(run: ReadyRun, directory: string) {
  const view = await mkdtemp(join(directory, "git-view-"));
  await git(run.workspace.path, ["init", "--bare", "--template=", run.base.commit.length === 64 ? "--object-format=sha256" : "--object-format=sha1", view]);
  await snapshot(run, view, run.base.commit);
  await git(run.workspace.path, [`--git-dir=${view}`, "update-ref", "--no-deref", "HEAD", run.base.commit]);
  return view;
}

export async function prepareHookView(run: ReadyRun, view: string) {
  const branch = run.workspace.branch;
  if (!branch) throw new WorkspaceError("A hook requires a selected branch.");
  const workspace = run.workspace.path;
  const tree = (await git(workspace, ["write-tree"])).trim();
  await snapshot(run, view, tree);
  const ref = `refs/heads/${branch}`;
  await git(workspace, [`--git-dir=${view}`, "update-ref", ref, run.base.commit]);
  await git(workspace, [`--git-dir=${view}`, "symbolic-ref", "HEAD", ref]);
}
