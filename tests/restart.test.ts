import { afterAll, expect, spyOn, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isActive } from "../src/run-store";
import { ownerAlive, parseElapsed } from "../src/liveness";
import {
  ExistingWorkError,
  loadRun,
  prepareWorkspace,
  selectBranch,
  type RunRecord,
} from "../src/workspace";
import { checkoutFixture, checkoutState, eligible, git, url } from "./support";

// Restarting an unsuccessful run: a fresh run ID and workspace, with every earlier attempt kept.
const temporary = await mkdtemp(join(tmpdir(), "one-piece-restart-"));
const cli = resolve(import.meta.dir, "../src/cli.ts");
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;
const issueURL = `${url}/issues/42`;

/** A checkout with a stand-in gh for an eligible issue and a Codex stand-in that cannot start. */
async function fixture(options: { codexDelay?: number } = {}) {
  const f = await checkoutFixture(temporary);
  const gh = join(f.bin, "gh");
  await writeFile(
    gh,
    `#!${process.execPath} --no-env-file
const args = process.argv.slice(2);
const connection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const fs = require("node:fs");
const root = ${JSON.stringify(f.root)};
if (args[0] === "repo" && fs.existsSync(root + "/pause")) {
  fs.renameSync(root + "/pause", root + "/waiting");
  while (fs.existsSync(root + "/waiting")) await Bun.sleep(20);
}
if (args.some(a => a.includes("closedByPullRequestsReferences(")) && fs.existsSync(root + "/pr")) {
  connection.nodes.push({ number: 9, state: "OPEN", url: "${url}/pull/9" });
}
let reply;
if (args[0] === 'repo') reply = { nameWithOwner: 'example/project', url: ${JSON.stringify(url)} };
else if (args.includes('graphql')) reply = { data: { repository: { issue: args.some(a => a.includes('timelineItems(')) ? { timelineItems: connection } : { closedByPullRequestsReferences: connection } } } };
else if (args.some(a => a.includes('/dependencies/') || a.includes('/comments'))) reply = [[]];
else reply = { number: 42, title: 'A feature', body: 'Issue body', html_url: ${JSON.stringify(issueURL)}, state: 'open', labels: [], user: { login: 'maintainer' }, issue_dependencies_summary: { total_blocked_by: 0 } };
console.log(JSON.stringify(reply));
`,
  );
  await chmod(gh, 0o755);
  const codex = join(f.bin, "codex");
  await writeFile(
    codex,
    `#!/bin/sh\n${options.codexDelay ? `sleep ${options.codexDelay}\n` : ""}exit 99\n`,
  );
  await chmod(codex, 0o755);
  return { ...f, codex, before: await checkoutState(f.checkout) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function submit(f: Fixture, ...options: string[]) {
  const script = `import { main } from ${JSON.stringify(cli)};\nprocess.exitCode = await main(${JSON.stringify(["run", "42", ...options])}, { codex: ${JSON.stringify(f.codex)} });`;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    cwd: f.checkout,
    env: {
      ...process.env,
      PATH: `${f.bin}:${process.env.PATH}`,
      ONE_PIECE_HOME: f.home,
      GIT_DIR: "/does-not-exist",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

async function runs(f: Fixture): Promise<RunRecord[]> {
  const directory = join(f.home, "runs");
  if (!existsSync(directory)) return [];
  const all = await Promise.all(
    (await readdir(directory)).map((id) => loadRun(id, { home: f.home })),
  );
  return all.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId),
  );
}

async function worktrees(f: Fixture) {
  return (await git(f.checkout, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .slice(1)
    .sort();
}

/** Every file of a run and its workspace, plus the workspace's Git state: what a restart must not touch. */
async function attemptState(f: Fixture, run: RunRecord) {
  const files: Record<string, string> = {};
  const walk = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = await readFile(path, "utf8");
    }
  };
  await walk(join(f.home, "runs", run.runId), "run/");
  if (existsSync(run.workspace.path))
    await walk(run.workspace.path, "workspace/");
  const workspace = existsSync(run.workspace.path)
    ? {
        head: await git(run.workspace.path, "rev-parse", "HEAD"),
        branch: await git(
          run.workspace.path,
          "symbolic-ref",
          "-q",
          "HEAD",
        ).catch(() => "(detached)"),
        status: await git(
          run.workspace.path,
          "status",
          "--porcelain=v2",
          "--untracked-files=all",
        ),
      }
    : null;
  const refs = (
    await git(f.checkout, "for-each-ref", "--format=%(refname) %(objectname)")
  )
    .split("\n")
    .filter(
      (ref) =>
        ref.startsWith(`refs/one-piece/runs/${run.runId}/`) ||
        (run.workspace.branch &&
          ref.startsWith(`refs/heads/${run.workspace.branch} `)),
    );
  return { files, workspace, refs };
}

/** The process ID of a process that has exited. */
async function stoppedProcess() {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

/** Makes a run look as if its process was killed mid-way: the record still says it is in progress. */
async function interrupt(f: Fixture, run: RunRecord) {
  const record = join(f.home, "runs", run.runId, "run.json");
  const data = JSON.parse(await readFile(record, "utf8"));
  await writeFile(
    record,
    JSON.stringify({
      ...data,
      owner: { pid: await stoppedProcess(), startedAt: data.owner.startedAt },
    }),
  );
}

test(
  "an ordinary resubmission reports existing work; --restart starts a fresh attempt and keeps the first",
  async () => {
    const f = await fixture();
    const first = await submit(f);
    expect(first.status).toBe(1);
    const [original] = await runs(f);
    expect(original!.state).toBe("failed");
    expect(original!.restartOf).toBeNull();
    // The earlier attempt holds a branch, a commit and uncommitted edits.
    await writeFile(
      join(original!.workspace.path, "app.txt"),
      "first attempt\n",
    );
    await git(
      original!.workspace.path,
      "switch",
      "--quiet",
      "--create",
      "feat/42-first",
    );
    await git(
      original!.workspace.path,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--quiet",
      "--all",
      "-m",
      "first attempt",
    );
    await writeFile(
      join(original!.workspace.path, "scratch.txt"),
      "left for inspection\n",
    );
    const record = join(f.home, "runs", original!.runId, "run.json");
    await writeFile(
      record,
      JSON.stringify({
        ...JSON.parse(await readFile(record, "utf8")),
        workspace: { ...original!.workspace, branch: "feat/42-first" },
      }),
    );
    const kept = await attemptState(
      f,
      await loadRun(original!.runId, { home: f.home }),
    );
    expect(kept.refs).toHaveLength(2);

    const repeat = await submit(f);
    expect(repeat.status).toBe(1);
    expect(repeat.stderr).toContain(
      `Existing work for ${issueURL}: run ${original!.runId} (failed`,
    );
    expect(repeat.stderr).toContain(
      `workspace ${original!.workspace.path}, branch feat/42-first`,
    );
    expect(repeat.stderr).toContain("resubmit with --restart");
    expect(repeat.stderr).toContain("No new work was started.");
    expect(await runs(f)).toHaveLength(1);

    const restarted = await submit(f, "--restart");
    expect(restarted.status).toBe(1);
    expect(restarted.stdout).toContain(`Eligible: ${issueURL}`);
    const [, fresh, ...others] = await runs(f);
    expect(others).toEqual([]);
    expect(fresh!.runId).not.toBe(original!.runId);
    expect(fresh!.restartOf).toBe(original!.runId);
    expect(fresh!.state).toBe("failed");
    expect(fresh!.workspace.path).not.toBe(original!.workspace.path);
    expect(restarted.stdout).toContain(
      `Restarting after run ${original!.runId} (failed): workspace ${original!.workspace.path}, branch feat/42-first. It is kept unchanged.`,
    );
    expect(restarted.stdout).toContain(
      `Run ${fresh!.runId}: workspace ${fresh!.workspace.path}`,
    );
    // The fresh workspace starts again from the remote default branch.
    expect(await readFile(join(fresh!.workspace.path, "app.txt"), "utf8")).toBe(
      "version 1\n",
    );
    expect(existsSync(join(fresh!.workspace.path, "scratch.txt"))).toBe(false);

    // Both attempts can be found: as linked worktrees, through the run records and the restart marker.
    expect(await worktrees(f)).toEqual(
      [original!.workspace.path, fresh!.workspace.path].sort(),
    );
    const marker = join(
      f.home,
      "claims/github.com/example/project/42.restarts",
      `${original!.runId}.json`,
    );
    expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({
      runId: fresh!.runId,
      restartOf: original!.runId,
    });
    expect(
      JSON.parse(
        await readFile(
          join(f.home, "claims/github.com/example/project/42.json"),
          "utf8",
        ),
      ).runId,
    ).toBe(original!.runId);

    // Nothing belonging to the first attempt changed, and the checkout is untouched.
    expect(
      await attemptState(f, await loadRun(original!.runId, { home: f.home })),
    ).toEqual(kept);
    expect(await checkoutState(f.checkout, ["feat/42-first"])).toEqual(
      f.before,
    );

    // The latest attempt is now the one reported, with its history.
    const again = await submit(f);
    expect(again.stderr).toContain(`run ${fresh!.runId} (failed`);
    expect(again.stderr).toContain(`Earlier attempts: ${original!.runId}.`);
  },
  SLOW,
);

test(
  "simultaneous restarts after a failure create exactly one new attempt",
  async () => {
    // The winner stays active while the others contend, so none of them may follow it.
    const f = await fixture({ codexDelay: 4 });
    await submit(f);
    const [original] = await runs(f);
    const kept = await attemptState(f, original!);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => submit(f, "--restart")),
    );
    const winners = results.filter((result) =>
      result.stdout.includes("Restarting after run"),
    );
    const losers = results.filter((result) =>
      result.stderr.includes("Existing work"),
    );
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    const [, fresh, ...others] = await runs(f);
    expect(others).toEqual([]);
    expect(fresh!.restartOf).toBe(original!.runId);
    for (const loser of losers) {
      expect(loser.stderr).toContain(fresh!.runId);
      expect(loser.stderr).toContain("No new work was started.");
    }
    expect(await worktrees(f)).toHaveLength(2);
    expect(await attemptState(f, original!)).toEqual(kept);
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "simultaneous ordinary submissions and restarts after a failure start at most one attempt",
  async () => {
    const f = await fixture({ codexDelay: 4 });
    await submit(f);
    const results = await Promise.all([
      submit(f),
      submit(f, "--restart"),
      submit(f),
      submit(f, "--restart"),
    ]);
    expect(
      results.filter((result) =>
        result.stdout.includes("Restarting after run"),
      ),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.stderr.includes("Existing work")),
    ).toHaveLength(3);
    expect(await runs(f)).toHaveLength(2);
    expect(await worktrees(f)).toHaveLength(2);
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "a restart cannot replace an active run, but can follow one that was interrupted",
  async () => {
    const f = await fixture();
    const options = { cwd: f.checkout, home: f.home };
    // This test process owns the run and is still running, so the run is active.
    const active = await prepareWorkspace(eligible, options);
    const kept = await attemptState(f, active);
    const refused = await prepareWorkspace(eligible, {
      ...options,
      restart: true,
    }).then(
      () => new Error("restarted"),
      (error: unknown) => error as Error,
    );
    expect(refused).toBeInstanceOf(ExistingWorkError);
    expect(refused.message).toContain(`run ${active.runId} (ready`);
    expect(refused.message).toContain(
      "still running, and a restart cannot replace an active run",
    );
    const cli = await submit(f, "--restart");
    expect(cli.stderr).toContain("a restart cannot replace an active run");
    expect(cli.stderr).toContain("No new work was started.");
    expect(await runs(f)).toHaveLength(1);
    expect(await attemptState(f, active)).toEqual(kept);

    // Once its process has gone, the run is unsuccessful even though its record says ready.
    await interrupt(f, active);
    const fresh = await prepareWorkspace(eligible, {
      ...options,
      restart: true,
    });
    expect(fresh.restartOf).toBe(active.runId);
    expect((await loadRun(active.runId, { home: f.home })).state).toBe("ready");
    expect(await worktrees(f)).toEqual(
      [active.workspace.path, fresh.workspace.path].sort(),
    );
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "a restart after a question or a committed candidate keeps the earlier branch and cannot reuse it",
  async () => {
    const f = await fixture();
    const options = { cwd: f.checkout, home: f.home };
    const first = await prepareWorkspace(eligible, options);
    await writeFile(join(first.workspace.path, "app.txt"), "candidate\n");
    await selectBranch(first.runId, "feat/42-feature", { home: f.home });
    await interrupt(f, first);
    const kept = await attemptState(
      f,
      await loadRun(first.runId, { home: f.home }),
    );

    const second = await prepareWorkspace(eligible, {
      ...options,
      restart: true,
    });
    // The occupied branch is never overwritten: the new attempt must pick another name.
    expect(
      selectBranch(second.runId, "feat/42-feature", { home: f.home }),
    ).rejects.toThrow("collides with local branch feat/42-feature");
    expect(
      await attemptState(f, await loadRun(first.runId, { home: f.home })),
    ).toEqual(kept);
    await selectBranch(second.runId, "feat/42-feature-2", { home: f.home });

    // A run that asked a question is unsuccessful too.
    const record = join(f.home, "runs", second.runId, "run.json");
    const data = JSON.parse(await readFile(record, "utf8"));
    await writeFile(
      record,
      JSON.stringify({
        ...data,
        state: "needs-clarification",
        question: "Which format?",
        workspace: { ...data.workspace, branch: null },
      }),
    );
    // Its process has finished; this test process recorded itself as the owner.
    await interrupt(f, second);
    const third = await prepareWorkspace(eligible, {
      ...options,
      restart: true,
    });
    expect(third.restartOf).toBe(second.runId);
    expect(await worktrees(f)).toHaveLength(3);
    expect(
      await checkoutState(f.checkout, ["feat/42-feature", "feat/42-feature-2"]),
    ).toEqual(f.before);
  },
  SLOW,
);

test(
  "a restart that fails before its workspace exists withdraws, leaving the earlier attempt latest",
  async () => {
    const f = await fixture();
    await submit(f);
    const [original] = await runs(f);
    const missing = join(f.root, "missing.git");
    await rename(f.remote, missing);
    const failed = await submit(f, "--restart");
    expect(failed.stderr).toContain("Cannot read the default branch");
    const [, withdrawn] = await runs(f);
    expect(withdrawn!.state).toBe("failed");
    expect(withdrawn!.restartOf).toBe(original!.runId);
    expect(
      existsSync(
        join(
          f.home,
          "claims/github.com/example/project/42.restarts",
          `${original!.runId}.json`,
        ),
      ),
    ).toBe(false);

    const repeat = await submit(f);
    expect(repeat.stderr).toContain(`run ${original!.runId} (failed`);
    await rename(missing, f.remote);
    const retry = await submit(f, "--restart");
    expect(retry.stdout).toContain(`Restarting after run ${original!.runId}`);
    expect(await worktrees(f)).toHaveLength(2);
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "--restart without earlier work starts the first attempt",
  async () => {
    const f = await fixture();
    const result = await submit(f, "--restart");
    expect(result.stdout).not.toContain("Restarting after run");
    const [run] = await runs(f);
    expect(run!.restartOf).toBeNull();
    expect(await worktrees(f)).toHaveLength(1);
  },
  SLOW,
);

test(
  "an unreadable latest attempt blocks a restart",
  async () => {
    const f = await fixture();
    await submit(f);
    const [original] = await runs(f);
    await writeFile(join(f.home, "runs", original!.runId, "run.json"), "{");
    const result = await submit(f, "--restart");
    expect(result.stderr).toContain(
      "its run record cannot be read. Inspect it before resubmitting.",
    );
    expect(await worktrees(f)).toHaveLength(1);
  },
  SLOW,
);

test("liveness distinguishes a running owner from a stopped or reused process ID", async () => {
  expect(parseElapsed("00:05")).toBe(5_000);
  expect(parseElapsed(" 01:02:03")).toBe(3_723_000);
  expect(parseElapsed("2-00:00:01")).toBe(172_801_000);
  expect(parseElapsed("soon")).toBeNull();
  const startedAt = new Date(performance.timeOrigin).toISOString();
  expect(await ownerAlive({ pid: process.pid, startedAt })).toBe(true);
  expect(await ownerAlive({ pid: await stoppedProcess(), startedAt })).toBe(
    false,
  );
  // The same process ID with another start time belongs to a different process.
  expect(
    await ownerAlive({
      pid: process.pid,
      startedAt: new Date(Date.parse(startedAt) - 3_600_000).toISOString(),
    }),
  ).toBe(false);
});

test(
  "a delayed restart cannot follow a faster restart that already failed",
  async () => {
    const f = await fixture();
    await submit(f);
    await writeFile(join(f.root, "pause"), "");
    const waiting = join(f.root, "waiting");
    const delayed = submit(f, "--restart");
    try {
      for (let i = 0; i < 500 && !existsSync(waiting); i++) await Bun.sleep(20);
      expect(existsSync(waiting)).toBe(true);
      const winner = await submit(f, "--restart");
      expect(winner.stdout).toContain("Restarting after run");
      expect((await runs(f))[1]!.state).toBe("failed");
    } finally {
      await rm(waiting, { force: true });
    }
    const loser = await delayed;
    expect(loser.stderr).toContain("Existing work");
    expect(loser.stderr).toContain((await runs(f))[1]!.runId);
    expect(await worktrees(f)).toHaveLength(2);
    expect(await runs(f)).toHaveLength(2);
  },
  SLOW,
);

test(
  "an open PR added after failure blocks restart before workspace creation",
  async () => {
    const f = await fixture();
    await submit(f);
    const original = await runs(f);
    expect(original[0]!.state).toBe("failed");
    await writeFile(join(f.root, "pr"), "");
    const result = await submit(f, "--restart");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Active pull request");
    expect(result.stderr).toContain(`${url}/pull/9`);
    expect(await runs(f)).toEqual(original);
    expect(await worktrees(f)).toHaveLength(1);
  },
  SLOW,
);

test(
  "missing and uninspectable owners stay active until the deadline plus grace",
  async () => {
    const f = await fixture();
    const run = await prepareWorkspace(eligible, {
      cwd: f.checkout,
      home: f.home,
    });
    const spawn = Bun.spawn;
    const ps = spyOn(Bun, "spawn").mockImplementation(() =>
      spawn(["/usr/bin/false"], { stdout: "pipe" }),
    );
    try {
      expect(await ownerAlive(run.owner!)).toBeNull();
      for (const attempt of [run, { ...run, owner: null }]) {
        for (const offset of [-1000, 0, 1000]) {
          const now = () =>
            new Date(Date.parse(run.createdAt) + 65 * 60_000 + offset);
          expect(await isActive(attempt, now)).toBe(offset < 0);
        }
      }
    } finally {
      ps.mockRestore();
    }
    const record = join(f.home, "runs", run.runId, "run.json");
    await writeFile(
      record,
      JSON.stringify({ ...run, owner: null, createdAt: "invalid" }),
    );
    expect(loadRun(run.runId, { home: f.home })).rejects.toThrow(
      "valid run record",
    );
  },
  SLOW,
);

test("timing out while inspecting a live owner gives an unknown result", async () => {
  const spawn = Bun.spawn;
  const ps = spyOn(Bun, "spawn").mockImplementation(() =>
    spawn(["/bin/sleep", "30"], { stdout: "pipe" }),
  );
  try {
    expect(
      await ownerAlive({
        pid: process.pid,
        startedAt: new Date(performance.timeOrigin).toISOString(),
      }),
    ).toBeNull();
  } finally {
    ps.mockRestore();
  }
}, 10_000);
