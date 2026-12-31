// Isolated workspaces and run records. The factory never edits the submitting
// checkout's files, index, HEAD or branches: it fetches into a factory-owned ref
// and adds a detached linked worktree outside the checkout.
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { EligibleIssue } from "./eligibility.ts";
import { factoryGit } from "./factory-git.ts";
import {
  canonical,
  factoryHome,
  releaseClaim,
  runPaths,
  saveRun,
  startRun,
  storageError,
  withBranchLock,
  WorkspaceError,
  type ReadyRun,
} from "./run-store.ts";
import { createSupervisor, stepFailure, supervise } from "./supervisor.ts";
export {
  ExistingWorkError,
  factoryHome,
  loadRun,
  WorkspaceError,
  type RunRecord,
  type RunState,
} from "./run-store.ts";

export class BranchCollisionError extends WorkspaceError {}
/** restart: begin a fresh attempt after the issue's latest run stopped unsuccessfully. */
export type WorkspaceOptions = {
  home?: string;
  cwd?: string;
  now?: () => Date;
  restart?: boolean;
  submittedAt?: Date;
};

function gitFailure(stderr: string) {
  if (
    /could not read Username|Authentication failed|Permission denied \(publickey/i.test(
      stderr,
    )
  )
    return "Git authentication failed. Check the remote's credentials.";
  if (
    /Repository not found|does not appear to be a git repository|repository .* does not exist/i.test(
      stderr,
    )
  )
    return "Git remote unavailable: it does not exist or your account cannot access it.";
}

function git(
  cwd: string,
  args: string[],
  obstacle: string,
  timeoutMs = 30_000,
) {
  return factoryGit(args, obstacle, timeoutMs, {
    cwd,
    env: { LC_ALL: "C" },
    fail: (message) => new WorkspaceError(message),
    classify: gitFailure,
  });
}

function parseRemoteURL(url: string): { host: string; path: string } | null {
  let host: string;
  let path: string;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (!["https:", "ssh:"].includes(parsed.protocol)) return null;
      host = parsed.hostname.toLowerCase();
      path = parsed.pathname;
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1]!.toLowerCase();
    path = scp[2]!;
  } else return null;
  path = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  return /^[^/]+\/[^/]+$/.test(path) ? { host, path } : null;
}

/** Git resolves insteadOf rules and uses the first URL for fetching. */
async function matchesRepository(
  checkout: string,
  name: string,
  repository: EligibleIssue["repository"],
) {
  const url = await git(
    checkout,
    ["remote", "get-url", "--", name],
    "Cannot read the Git fetch URL.",
  );
  const remote = parseRemoteURL(url.replace(/\n$/, ""));
  return (
    remote?.host === repository.host.toLowerCase() &&
    remote.path === repository.nameWithOwner.toLowerCase()
  );
}

/** Pushes go to the remote's push URL, which can differ from the one it fetches from. */
export async function confirmPushRemote(
  checkout: string,
  name: string,
  repository: EligibleIssue["repository"],
) {
  const output = await git(
    checkout,
    ["remote", "get-url", "--push", "--all", "--", name],
    `Cannot read the push URL of remote ${name}.`,
  );
  const urls = output.split("\n").filter(Boolean);
  const parsed = urls.map(parseRemoteURL);
  if (
    !(await matchesRepository(checkout, name, repository)) ||
    parsed.length !== 1 ||
    parsed[0]?.host !== repository.host.toLowerCase() ||
    parsed[0].path !== repository.nameWithOwner.toLowerCase()
  ) {
    throw new WorkspaceError(
      `Remote ${name} no longer fetches from and pushes only to ${repository.url}. Nothing was pushed.`,
    );
  }
}

async function findRemote(
  checkout: string,
  repository: EligibleIssue["repository"],
): Promise<string> {
  const obstacle = "Cannot read the checkout's Git remotes.";
  const output = await git(checkout, ["remote"], obstacle);
  const names: string[] = [];
  for (const name of output.split("\n").filter(Boolean)) {
    if (name.startsWith("-")) continue;
    if (await matchesRepository(checkout, name, repository)) names.push(name);
  }
  const [name] = names;
  if (name && names.length === 1) return name;
  if (!name)
    throw new WorkspaceError(
      `No Git remote in the checkout points to ${repository.url}. Add one, then resubmit.`,
    );
  throw new WorkspaceError(
    `Several Git remotes point to ${repository.url} (${names.join(", ")}). Keep one, then resubmit.`,
  );
}

export async function defaultBranch(
  checkout: string,
  remote: string,
): Promise<string> {
  const output = await git(
    checkout,
    ["ls-remote", "--symref", remote, "HEAD"],
    `Cannot read the default branch of remote ${remote}.`,
    60_000,
  );
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output)?.[1];
  const valid =
    branch &&
    (await git(checkout, ["check-ref-format", `refs/heads/${branch}`], "").then(
      () => true,
      () => false,
    ));
  if (!branch || !valid)
    throw new WorkspaceError(
      `Remote ${remote} did not report a valid default branch.`,
    );
  return branch;
}

/**
 * Claims the issue, fetches the remote default branch and adds a detached worktree at
 * that exact commit. A repeat or simultaneous submission throws ExistingWorkError. With
 * `restart`, a stopped unsuccessful attempt is followed by a new run and workspace, and is
 * left as it was; an active run is never replaced.
 */
export async function prepareWorkspace(
  issue: EligibleIssue,
  options: WorkspaceOptions = {},
): Promise<ReadyRun> {
  const now = options.now ?? (() => new Date());
  const restartAt = options.restart ? (options.submittedAt ?? now()) : null;
  try {
    const home = await canonical(options.home ?? factoryHome());
    const top = await git(
      options.cwd ?? process.cwd(),
      ["rev-parse", "--show-toplevel"],
      "Run one-piece from a Git checkout (not a bare repository).",
    );
    const checkout = await realpath(top.replace(/\n$/, ""));
    return await prepareRun(home, checkout, issue, now, restartAt);
  } catch (error) {
    throw storageError(error);
  }
}

async function prepareRun(
  home: string,
  checkout: string,
  issue: EligibleIssue,
  now: () => Date,
  restartAt: Date | null,
): Promise<ReadyRun> {
  const started = await startRun(home, checkout, issue, now, restartAt);
  let run = started.run;
  const { runId } = run;
  const ref = `refs/one-piece/runs/${runId}/base`;
  let step = "recording the issue claim";
  let fetchStarted = false;
  try {
    run = await saveRun(
      home,
      { ...run, lastCompletedStep: "claimed issue" },
      now,
    );
    step = "finding the repository remote";
    const remote = await findRemote(checkout, issue.repository);
    step = "fetching the remote default branch";
    const branch = await defaultBranch(checkout, remote);
    // A factory-owned ref pins the exact commit. An empty refmap keeps remote-tracking
    // branches unchanged, and FETCH_HEAD is not written.
    fetchStarted = true;
    await git(
      checkout,
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--refmap=",
        remote,
        `+refs/heads/${branch}:${ref}`,
      ],
      `Cannot fetch ${branch} from remote ${remote}.`,
      120_000,
    );
    const commit = (
      await git(
        checkout,
        ["rev-parse", "--verify", `${ref}^{commit}`],
        "Cannot resolve the fetched default branch commit.",
      )
    ).trim();
    const base = { remote, branch, commit, ref };
    run = await saveRun(
      home,
      { ...run, base, lastCompletedStep: "fetched default branch" },
      now,
    );
    step = "creating the worktree";
    await git(
      checkout,
      ["worktree", "add", "--detach", run.workspace.path, commit],
      "Cannot create the worktree.",
      120_000,
    );
    const head = (
      await git(
        run.workspace.path,
        ["rev-parse", "HEAD"],
        "Cannot read the new worktree.",
      )
    ).trim();
    if (head !== commit)
      throw new WorkspaceError(
        "The new worktree did not start at the fetched commit.",
      );
    return await saveRun<ReadyRun>(
      home,
      { ...run, base, state: "ready", lastCompletedStep: "created worktree" },
      now,
    );
  } catch (error) {
    const failure = stepFailure(step, error, storageError(error).message);
    // Without a workspace there is no work to protect, so a later submission may try again.
    // The claim is withdrawn before the failure is saved: a restart that reads the failure
    // then sees the withdrawal.
    if (!existsSync(run.workspace.path)) {
      if (fetchStarted) {
        // Fetch may have written the ref even if its completion was interrupted.
        const cleanup = createSupervisor({
          deadline: new Date(Date.now() + 3000),
        });
        try {
          await supervise(cleanup, () =>
            git(
              checkout,
              ["update-ref", "-d", ref],
              "Cannot remove the factory base ref.",
              3000,
            ),
          );
        } catch {
          failure.reason += ` Could not confirm removal of ${ref}.`;
        } finally {
          cleanup.close();
        }
      }
      await releaseClaim(started.claim, runId);
    }
    // A second storage failure must not mask the step that originally failed.
    await saveRun(home, { ...run, state: "failed", failure }, now).catch(
      () => undefined,
    );
    throw new WorkspaceError(failure.reason, runId, started.record, {
      cause: error,
    });
  }
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

async function collision(run: ReadyRun, branch: string) {
  const workspace = run.workspace.path;
  const local = (
    await git(
      workspace,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
      "Cannot list local branches.",
    )
  )
    .split("\n")
    .find((name) => overlaps(name, branch));
  if (local) return `local branch ${local}`;

  // Query only possible conflicts: each ancestor, the name itself and descendants.
  const patterns = [`refs/heads/${branch}`, `refs/heads/${branch}/*`];
  for (let i = branch.indexOf("/"); i !== -1; i = branch.indexOf("/", i + 1)) {
    patterns.push(`refs/heads/${branch.slice(0, i)}`);
  }
  const { remote } = run.base;
  const output = await git(
    run.checkout,
    ["ls-remote", "--heads", remote, ...patterns],
    `Cannot list branches on remote ${remote}.`,
    60_000,
  );
  for (const line of output.split("\n")) {
    const name = line.split("\t")[1]?.replace(/^refs\/heads\//, "");
    if (name && overlaps(name, branch))
      return `branch ${name} on remote ${remote}`;
  }
  return null;
}

/** Branch names that exist in the checkout or on the run's remote, for the agent's brief. */
export async function existingBranches(run: ReadyRun): Promise<string[]> {
  const local = await git(
    run.workspace.path,
    ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
    "Cannot list local branches.",
  );
  const { remote } = run.base;
  const output = await git(
    run.checkout,
    ["ls-remote", "--heads", remote],
    `Cannot list branches on remote ${remote}.`,
    60_000,
  );
  const names = [
    ...local.split("\n"),
    ...output
      .split("\n")
      .map((line) => line.split("\t")[1]?.replace(/^refs\/heads\//, "") ?? ""),
  ];
  return [...new Set(names.filter(Boolean))].sort();
}

/**
 * Creates and checks out a branch in a ready workspace at its current HEAD, carrying any
 * uncommitted workspace changes. Never overwrites an existing local or remote branch.
 */
export async function selectBranch(
  runId: string,
  branch: string,
  options: { home?: string; now?: () => Date } = {},
): Promise<ReadyRun> {
  try {
    const home = await canonical(options.home ?? factoryHome());
    return await withBranchLock(home, runId, (run) =>
      createBranch(home, run, branch, options.now ?? (() => new Date())),
    );
  } catch (error) {
    throw storageError(error);
  }
}

async function createBranch(
  home: string,
  run: ReadyRun,
  branch: string,
  now: () => Date,
) {
  const { runId } = run;
  const record = runPaths(home, runId).record;
  const fail = (message: string) => new WorkspaceError(message, runId, record);
  const workspace = run.workspace.path;
  const invalid = fail(
    `Branch name '${branch}' is not a valid Git branch name.`,
  );
  if (
    !branch ||
    branch.startsWith("-") ||
    branch.includes("@{") ||
    branch === "HEAD"
  )
    throw invalid;
  const normalized = (
    await git(
      workspace,
      ["check-ref-format", "--branch", branch],
      "Invalid branch.",
    ).catch(() => null)
  )?.trim();
  if (normalized !== branch) throw invalid;

  // A prior interrupted selection may have switched HEAD before saving its record.
  const head = await git(
    workspace,
    ["rev-parse", "--symbolic-full-name", "HEAD"],
    "Cannot read the workspace HEAD.",
  );
  if (head.trim() !== "HEAD")
    throw fail(
      "The workspace is already on a branch. Inspect it before retrying.",
    );
  if (!(await matchesRepository(workspace, run.base.remote, run.repository)))
    throw fail("The workspace remote has changed.");
  const occupied = await collision(run, branch);
  if (occupied)
    throw new BranchCollisionError(
      `Branch '${branch}' collides with ${occupied}. Choose another name; nothing was overwritten.`,
      runId,
      record,
    );

  try {
    await git(
      workspace,
      ["switch", "--no-guess", "--create", branch],
      `Cannot create branch '${branch}'.`,
    );
  } catch (error) {
    const raced = await collision(run, branch).catch(() => null);
    if (raced)
      throw new BranchCollisionError(
        `Branch '${branch}' collides with ${raced}. Choose another name; nothing was overwritten.`,
        runId,
        record,
      );
    throw error;
  }
  const current = (
    await git(
      workspace,
      ["symbolic-ref", "HEAD"],
      "Cannot read the workspace branch.",
    )
  ).trim();
  if (current !== `refs/heads/${branch}`)
    throw fail(`The workspace is not on branch '${branch}' after creating it.`);
  return saveRun(
    home,
    {
      ...run,
      workspace: { ...run.workspace, branch },
      lastCompletedStep: "selected branch",
    },
    now,
  );
}
