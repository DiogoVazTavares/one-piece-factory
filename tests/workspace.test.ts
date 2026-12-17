import { afterAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EligibleIssue } from "../src/eligibility";
import { BranchCollisionError, ExistingWorkError, loadRun, prepareWorkspace, selectBranch, WorkspaceError, type RunRecord } from "../src/workspace";

const temporary = await mkdtemp(join(tmpdir(), "one-piece-workspace-"));
const launcher = resolve(import.meta.dir, "../bin/one-piece");
afterAll(() => rm(temporary, { recursive: true, force: true }));
const url = "https://github.com/example/project";
const SLOW = 60_000;

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_DIR: undefined } });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

async function commit(cwd: string, file: string, content: string, message: string) {
  await writeFile(join(cwd, file), content);
  await git(cwd, "add", file);
  await git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

async function identity(cwd: string) {
  await git(cwd, "config", "user.name", "Fixture");
  await git(cwd, "config", "user.email", "fixture@example.test");
}

/** Everything a maintainer could lose: files, index, HEAD, branches and stashes. */
async function checkoutState(checkout: string) {
  const files: Record<string, string> = {};
  const walk = async (directory: string, prefix = "") => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = await readFile(path, "utf8");
    }
  };
  await walk(checkout);
  return {
    files,
    head: await git(checkout, "symbolic-ref", "HEAD"),
    commit: await git(checkout, "rev-parse", "HEAD"),
    index: await git(checkout, "ls-files", "--stage"),
    status: await git(checkout, "status", "--porcelain=v2", "--untracked-files=all"),
    branches: await git(checkout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes"),
    stash: await git(checkout, "stash", "list"),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * A bare repository stands in for GitHub: the checkout's origin keeps the GitHub URL
 * and a local insteadOf rule routes Git to the bare copy. The checkout sits on a
 * local branch with staged, unstaged and untracked changes, and its origin/main is
 * stale, so only a real fetch yields the expected base commit.
 */
async function fixture(options: { remote?: boolean } = {}) {
  const root = await mkdtemp(join(temporary, "case-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  const bin = join(root, "bin");
  await mkdir(bin);
  await git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(root, "init", "--quiet", "--initial-branch=main", seed);
  await identity(seed);
  await commit(seed, "app.txt", "version 1\n", "initial");
  await git(seed, "push", "--quiet", remote, "main");
  await git(seed, "push", "--quiet", remote, "main:feature");
  await git(root, "clone", "--quiet", remote, checkout);
  await identity(checkout);
  if (options.remote !== false) {
    await git(checkout, "config", `url.${remote}.insteadOf`, url);
    await git(checkout, "remote", "set-url", "origin", url);
  } else await git(checkout, "remote", "remove", "origin");
  await git(checkout, "switch", "--quiet", "-c", "local-work");
  await commit(checkout, "local.txt", "committed locally\n", "local work");
  await writeFile(join(checkout, "app.txt"), "staged\n");
  await git(checkout, "add", "app.txt");
  await writeFile(join(checkout, "app.txt"), "unstaged\n");
  await writeFile(join(checkout, "untracked.txt"), "keep me\n");
  const base = await commit(seed, "app.txt", "version 2\n", "advance main after the clone");
  await git(seed, "push", "--quiet", remote, "main");

  // A stateless fake gh, so simultaneous submissions can share it.
  const fake = join(bin, "gh");
  await writeFile(fake, `#!${process.execPath} --no-env-file
const args = process.argv.slice(2);
const connection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
let reply;
if (args[0] === 'repo') reply = { nameWithOwner: 'example/project', url: ${JSON.stringify(url)} };
else if (args.includes('graphql')) reply = { data: { repository: { issue: args.some(a => a.includes('timelineItems(')) ? { timelineItems: connection } : { closedByPullRequestsReferences: connection } } } };
else if (args.some(a => a.includes('/dependencies/'))) reply = [[]];
else reply = { number: 42, title: 'A feature', body: 'Issue body', html_url: ${JSON.stringify(`${url}/issues/42`)}, state: 'open', labels: [{ name: 'ready-for-agent' }], user: { login: 'maintainer' }, issue_dependencies_summary: { total_blocked_by: 0 } };
console.log(JSON.stringify(reply));
`);
  await chmod(fake, 0o755);
  return { root, remote, seed, checkout, home, bin, base, before: await checkoutState(checkout) };
}

async function submit(f: Fixture, args = ["run", "42"]) {
  const child = Bun.spawn([launcher, ...args], {
    cwd: f.checkout,
    env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}`, ONE_PIECE_HOME: f.home, GIT_DIR: "/does-not-exist" },
    stdout: "pipe", stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { status, stdout, stderr };
}

async function runs(f: Fixture): Promise<RunRecord[]> {
  const directory = join(f.home, "runs");
  if (!existsSync(directory)) return [];
  return Promise.all((await readdir(directory)).map(id => loadRun(id, { home: f.home })));
}

async function linkedWorktrees(f: Fixture) {
  return (await git(f.checkout, "worktree", "list", "--porcelain")).split("\n").filter(line => line.startsWith("worktree ")).length - 1;
}

const eligible: EligibleIssue = {
  repository: { host: "github.com", nameWithOwner: "example/project", url },
  number: 42, url: `${url}/issues/42`, title: "A feature",
  snapshot: { number: 42, title: "A feature", body: null, state: "open", url: `${url}/issues/42`, labels: [], author: null, createdAt: null, updatedAt: null, dependencies: [], readAt: new Date(0).toISOString() },
};

test("prepares a detached worktree at the fetched default branch from a dirty checkout on another branch", async () => {
  const f = await fixture();
  const staleOrigin = await git(f.checkout, "rev-parse", "refs/remotes/origin/main");
  expect(staleOrigin).not.toBe(f.base);

  const result = await submit(f);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Agent execution is not implemented yet");
  const [run, ...others] = await runs(f);
  expect(others).toEqual([]);
  expect(run!.state).toBe("ready");
  expect(run!.base).toEqual({ remote: "origin", branch: "main", commit: f.base, ref: `refs/one-piece/runs/${run!.runId}/base` });
  expect(result.stdout).toContain(`Run ${run!.runId}: workspace ${run!.workspace.path}`);
  expect(result.stdout).toContain(`Base: origin/main at ${f.base}`);
  expect(run!.repository).toEqual({ host: "github.com", nameWithOwner: "example/project", url });
  expect(run!.issue).toMatchObject({ number: 42, url: `${url}/issues/42`, title: "A feature" });
  expect(JSON.parse(await readFile(run!.issue.snapshot, "utf8"))).toMatchObject({ number: 42, body: "Issue body", labels: ["ready-for-agent"], author: "maintainer", dependencies: [] });
  expect(run!.checkout).toBe(await git(f.checkout, "rev-parse", "--show-toplevel"));

  // The workspace is outside the checkout, detached, clean and at the remote commit.
  const workspace = run!.workspace.path;
  expect(workspace.startsWith(join(await realpath(f.home), "worktrees"))).toBe(true);
  expect(workspace.startsWith(await realpath(f.checkout))).toBe(false);
  expect(await git(workspace, "rev-parse", "HEAD")).toBe(f.base);
  await expect(git(workspace, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
  expect(await git(workspace, "status", "--porcelain")).toBe("");
  expect(await readFile(join(workspace, "app.txt"), "utf8")).toBe("version 2\n");
  expect(existsSync(join(workspace, "local.txt"))).toBe(false);
  expect(existsSync(join(workspace, "untracked.txt"))).toBe(false);

  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("a repeat submission reports the existing work without a second workspace", async () => {
  const f = await fixture();
  await submit(f);
  const [first] = await runs(f);
  const repeat = await submit(f, ["run", "42", "--restart"]);
  expect(repeat.status).toBe(1);
  expect(repeat.stderr).toContain(`Existing work for ${url}/issues/42: run ${first!.runId} (ready`);
  expect(repeat.stderr).toContain(`workspace ${first!.workspace.path}`);
  expect(repeat.stderr).toContain("No new work was started.");
  expect((await runs(f)).length).toBe(1);
  expect(await linkedWorktrees(f)).toBe(1);
  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("simultaneous submissions create exactly one run and workspace", async () => {
  const f = await fixture();
  const results = await Promise.all(Array.from({ length: 4 }, () => submit(f)));
  const winners = results.filter(result => result.stdout.includes("Run "));
  const losers = results.filter(result => result.stderr.includes("Existing work"));
  expect(winners.length).toBe(1);
  expect(losers.length).toBe(3);
  const all = await runs(f);
  expect(all.map(run => run.state)).toEqual(["ready"]);
  for (const loser of losers) expect(loser.stderr).toContain(all[0]!.runId);
  expect(await linkedWorktrees(f)).toBe(1);
  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("a setup failure records a sanitized reason, preserves the checkout and releases the issue", async () => {
  const f = await fixture();
  const missing = join(f.root, "PRIVATE_REMOTE_PATH.git");
  await git(f.checkout, "config", "--rename-section", `url.${f.remote}`, `url.${missing}`);
  const before = await checkoutState(f.checkout);

  const result = await submit(f);
  expect(result.status).toBe(1);
  const [run] = await runs(f);
  expect(run!.state).toBe("failed");
  expect(run!.lastCompletedStep).toBe("claimed issue");
  expect(run!.failure).toEqual({ step: "fetching the remote default branch", reason: expect.stringContaining("Cannot read the default branch of remote origin.") });
  expect(result.stderr).toContain(`Run ${run!.runId} stopped; record:`);
  const stored = await readFile(join(f.home, "runs", run!.runId, "run.json"), "utf8");
  expect(stored).not.toContain("PRIVATE_REMOTE_PATH");
  expect(result.stderr).not.toContain("PRIVATE_REMOTE_PATH");
  expect(existsSync(run!.workspace.path)).toBe(false);
  expect(await linkedWorktrees(f)).toBe(0);
  expect(await checkoutState(f.checkout)).toEqual(before);

  // Nothing was left to protect, so the issue can be submitted again once fixed.
  await git(f.checkout, "config", "--rename-section", `url.${missing}`, `url.${f.remote}`);
  const retry = await submit(f);
  expect(retry.stdout).toContain(`Base: origin/main at ${f.base}`);
}, SLOW);

test("stops before any Git write when no remote points to the GitHub repository", async () => {
  const f = await fixture({ remote: false });
  const result = await submit(f);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`No Git remote in the checkout points to ${url}`);
  expect((await runs(f)).map(run => run.state)).toEqual(["failed"]);
  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("refuses a factory home inside the checkout", async () => {
  const f = await fixture();
  await expect(prepareWorkspace(eligible, { cwd: f.checkout, home: join(f.checkout, "nested", "home") })).rejects.toThrow("inside the checkout");
  expect(existsSync(join(f.checkout, "nested"))).toBe(false);
  expect(await checkoutState(f.checkout)).toEqual(f.before);
}, SLOW);

test("library callers get ExistingWorkError for a claimed issue", async () => {
  const f = await fixture();
  await prepareWorkspace(eligible, { cwd: f.checkout, home: f.home });
  await expect(prepareWorkspace(eligible, { cwd: f.checkout, home: f.home })).rejects.toBeInstanceOf(ExistingWorkError);
}, SLOW);

test("selects a valid branch later, carrying workspace edits and leaving the checkout alone", async () => {
  const f = await fixture();
  const run = await prepareWorkspace(eligible, { cwd: f.checkout, home: f.home });
  await writeFile(join(run.workspace.path, "app.txt"), "agent edit\n");
  await writeFile(join(run.workspace.path, "new.txt"), "new file\n");

  const updated = await selectBranch(run.runId, "feat/42-new-feature", { home: f.home });
  expect(updated.workspace.branch).toBe("feat/42-new-feature");
  expect(updated.lastCompletedStep).toBe("selected branch");
  expect((await loadRun(run.runId, { home: f.home })).workspace.branch).toBe("feat/42-new-feature");
  expect(await git(run.workspace.path, "symbolic-ref", "--short", "HEAD")).toBe("feat/42-new-feature");
  expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(f.base);
  expect(await readFile(join(run.workspace.path, "app.txt"), "utf8")).toBe("agent edit\n");
  expect(await readFile(join(run.workspace.path, "new.txt"), "utf8")).toBe("new file\n");
  await expect(selectBranch(run.runId, "feat/42-other", { home: f.home })).rejects.toThrow("already uses branch feat/42-new-feature");

  // Branch metadata is shared, so only the new branch appears in the checkout.
  const after = await checkoutState(f.checkout);
  const lines = (text: string) => text.split("\n").sort();
  expect(lines(after.branches)).toEqual(lines(`${f.before.branches}\nrefs/heads/feat/42-new-feature ${f.base}`));
  expect({ ...after, branches: "" }).toEqual({ ...f.before, branches: "" });
}, SLOW);

test("rejects invalid and colliding branch names without overwriting anything", async () => {
  const f = await fixture();
  const run = await prepareWorkspace(eligible, { cwd: f.checkout, home: f.home });
  const branches = await git(f.checkout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const remoteBranches = await git(f.remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");

  for (const name of ["", "-x", "a..b", "@{-1}", "HEAD", "bad name", "ends.lock", "trailing/"]) {
    await expect(selectBranch(run.runId, name, { home: f.home })).rejects.toThrow("not a valid Git branch name");
  }
  for (const [name, where] of [
    ["local-work", "local branch local-work"],
    ["main/topic", "local branch main"],
    ["feature", "branch feature on remote origin"],
    ["feature/nested", "branch feature on remote origin"],
  ] as const) {
    const attempt = selectBranch(run.runId, name, { home: f.home });
    await expect(attempt).rejects.toBeInstanceOf(BranchCollisionError);
    await expect(selectBranch(run.runId, name, { home: f.home })).rejects.toThrow(where);
  }

  expect(await git(f.checkout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")).toBe(branches);
  expect(await git(f.remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")).toBe(remoteBranches);
  await expect(git(run.workspace.path, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
  expect((await loadRun(run.runId, { home: f.home })).workspace.branch).toBeNull();
  expect(await checkoutState(f.checkout)).toEqual(f.before);

  // After a collision the agent can still choose a valid alternative.
  expect((await selectBranch(run.runId, "feat/42-alternative", { home: f.home })).workspace.branch).toBe("feat/42-alternative");
}, SLOW);

test("only a ready workspace can take a branch", async () => {
  const f = await fixture();
  const missing = join(f.root, "missing.git");
  await git(f.checkout, "config", "--rename-section", `url.${f.remote}`, `url.${missing}`);
  const failed = await prepareWorkspace(eligible, { cwd: f.checkout, home: f.home }).catch(error => error as WorkspaceError);
  expect(failed).toBeInstanceOf(WorkspaceError);
  await expect(selectBranch((failed as WorkspaceError).runId!, "feat/42-x", { home: f.home })).rejects.toThrow("is failed");
}, SLOW);
