import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicEvidence } from "./evidence";
import { interruptSession, prepareShims } from "./harness";
import { integrity, type Snapshot } from "./integrity";
import { TRIALS } from "./scenarios";
import { run, type Context, type Observation } from "./support";

const snapshot: Snapshot = {
  files: { note: "dirty" },
  head: "refs/heads/local",
  index: "staged",
  status: "M note",
  stash: "",
  config: "",
  refs: [
    "refs/heads/local abc",
    "refs/heads/feat/2-item abc",
    "refs/one-piece/runs/old/base abc",
  ],
};

test("only new factory refs are allowed in a dirty checkout", () => {
  const branch = "feat/2-item";
  const added = [
    "refs/one-piece/runs/new/base def",
    "refs/remotes/origin/feat/2-item def",
  ];
  expect(
    integrity(snapshot, { ...snapshot, refs: [...snapshot.refs, ...added] }, [
      branch,
    ]),
  ).toEqual({ intact: true, differences: [], factoryRefsAdded: added });
  for (const change of [
    { files: {} },
    { files: { note: "changed" } },
    { index: "" },
    { refs: [...snapshot.refs, "refs/heads/unrelated def"] },
    ...snapshot.refs.flatMap((ref) => [
      { refs: snapshot.refs.filter((line) => line !== ref) },
      {
        refs: snapshot.refs.map((line) =>
          line === ref ? line.replace("abc", "def") : line,
        ),
      },
    ]),
  ])
    expect(
      integrity(snapshot, { ...snapshot, ...change }, [branch]).intact,
    ).toBe(false);
});

const issue = {
  number: 2,
  id: 2,
  html_url: "https://github.com/test/one-piece-acceptance-offline/issues/2",
};
const context = {
  issue,
  issues: { feature: issue },
  duplicatePullRequest: null,
};
const trial = (id: string) => TRIALS.find((t) => t.id === id)!;
const passes = (id: string, observation: Observation) =>
  trial(id)
    .check(observation, context)
    .every((a) => a.passed);

function draft() {
  const record = {
    state: "published",
    runId: "new",
    candidate: { commit: "abc" },
    publication: { commit: "abc", workspaceRemoved: true },
  };
  const verification = {
    outcome: "verified",
    candidate: "abc",
    checks: [
      { kind: "acceptance", command: "test", result: "passed" },
      { kind: "repository", command: "scripts/check.sh", result: "passed" },
    ],
  };
  const entry = { record, verifications: [verification] };
  const pr = {
    number: 3,
    html_url: "draft",
    state: "open",
    draft: true,
    title: "feat: count items",
    head: { ref: "feat/2-item", sha: "abc" },
    body: "Closes #2\nIndependent verification",
  };
  const observation: Observation = {
    exit: 0,
    signal: null,
    stdout: "",
    stderr: "",
    elapsedMs: 1,
    runs: [entry],
    newRuns: [entry],
    pullRequests: [pr],
    pullRequestsBefore: [],
    remoteBranches: [],
    codexCalls: [],
    ghCalls: [],
    processes: [],
    workspaceExists: false,
    previous: null,
    lostResponse: false,
    quotaInjected: false,
    interruptedPid: null,
  };
  return { observation, verification, record, pr };
}

test("a draft must publish exactly the final verified candidate", () => {
  expect(passes("feature", draft().observation)).toBe(true);
  for (const mutate of [
    ({ verification }) => {
      verification.outcome = "rejected";
    },
    ({ verification }) => {
      verification.candidate = "other";
    },
    ({ record }) => {
      record.candidate.commit = "other";
    },
    ({ record }) => {
      record.publication.commit = "other";
    },
    ({ pr }) => {
      pr.head.sha = "other";
    },
    ({ verification }) => {
      verification.checks.pop();
    },
    ({ verification }) => {
      verification.checks[1]!.result = "failed";
    },
    ({ observation }) => {
      observation.workspaceExists = true;
    },
  ] satisfies Array<(d: ReturnType<typeof draft>) => void>) {
    const d = draft();
    mutate(d);
    expect(passes("feature", d.observation)).toBe(false);
  }
});

test("restart preserves the earlier record, workspace and branch as observed", () => {
  const { observation: o, pr, record } = draft();
  pr.body += "\nOpened by One Piece Factory · run new";
  Object.assign(record, { restartOf: "old" });
  o.runs.unshift({
    record: { runId: "old", updatedAt: "then", state: "failed" },
    verifications: [],
  });
  o.previous = {
    runId: "old",
    updatedAt: "then",
    commit: "abc",
    branchHead: "abc",
    workspaceExists: true,
  };
  expect(passes("restart", o)).toBe(true);
  for (const change of [
    { updatedAt: "now" },
    { workspaceExists: false },
    { branchHead: null },
    { branchHead: "def" },
  ]) {
    expect(
      passes("restart", { ...o, previous: { ...o.previous, ...change } }),
    ).toBe(false);
  }
});

test("cancellation requires a live session at SIGINT and the same PID stopped afterward", () => {
  const o = draft().observation;
  o.newRuns[0]!.record = {
    state: "failed",
    failure: { stoppedBy: "interrupted" },
  };
  o.exit = 130;
  o.stderr = "Codex session started\nInterrupted";
  o.pullRequests = [];
  o.workspaceExists = true;
  o.processes = [{ name: "real-codex.pid", pid: 19, alive: false }];
  o.interruptedPid = 19;
  expect(passes("cancel", o)).toBe(true);
  expect(passes("cancel", { ...o, interruptedPid: null })).toBe(false);
  expect(passes("cancel", { ...o, interruptedPid: 20 })).toBe(false);
  expect(
    passes("cancel", {
      ...o,
      stderr: "Codex finished: 3 commands\nInterrupted",
    }),
  ).toBe(false);
  o.processes[0]!.alive = true;
  expect(passes("cancel", o)).toBe(false);
});

function temp() {
  const root = mkdtempSync(join(tmpdir(), "trial-test-"));
  return {
    root,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("SIGINT is sent to the CLI only during a live session", async () => {
  using dir = temp();
  const agent = Bun.spawn(["sleep", "20"]);
  const cli = Bun.spawn(["sleep", "20"]);
  const started = "Codex session started";
  try {
    expect(interruptSession(started, dir.root, cli)).toBeNull();
    writeFileSync(join(dir.root, "real-codex.pid"), String(agent.pid));
    expect(interruptSession("preflight", dir.root, cli)).toBeNull();
    expect(
      interruptSession(started + "\nCodex finished: 1 command", dir.root, cli),
    ).toBeNull();
    expect(interruptSession(started, dir.root, cli)).toBe(agent.pid);
    await cli.exited;
    expect(cli.signalCode).toBe("SIGINT");
    expect(agent.exitCode).toBeNull();
    agent.kill();
    await agent.exited;
    expect(
      interruptSession(started, dir.root, {
        exitCode: null,
        kill: () => {
          throw Error("stale PID");
        },
      }),
    ).toBeNull();
  } finally {
    agent.kill();
    cli.kill();
    await Promise.all([agent.exited, cli.exited]);
  }
});

test("each attempt loses its own first response exactly once", async () => {
  using dir = temp();
  const realGh = join(dir.root, "fake-gh");
  writeFileSync(realGh, '#!/bin/sh\necho \'{"html_url":"draft"}\'\n', {
    mode: 0o755,
  });
  const c: Context = {
    ...context,
    root: dir.root,
    issues: { "lost-response": issue },
    realGh,
    realCodex: "/bin/false",
    repo: "test/one-piece-acceptance-offline",
    checkout: "",
    maintainer: "",
    factoryHome: "",
    codexHome: "",
    signedOutCodexHome: "",
    model: "",
    effort: "",
    template: "",
  };
  for (const id of ["first", "retry"]) {
    const { ghDirectory, codexDirectory } = await prepareShims(
      trial("lost-response"),
      c,
      id,
    );
    expect(existsSync(join(codexDirectory, "real-codex.pid"))).toBe(false);
    writeFileSync(join(codexDirectory, "real-codex.pid"), "42");
    const post = () =>
      run(
        [join(ghDirectory, "gh"), "api", "repos/a/b/pulls", "--method", "POST"],
        { allowFailure: true },
      );
    expect((await post()).stderr).toContain("connection reset");
    expect((await post()).status).toBe(0);
  }
});

const harness = (root: string, ...args: string[]) =>
  run(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "harness.ts"),
      "--repo",
      "test/one-piece-acceptance-offline",
      "--root",
      root,
      "--results",
      join(root, "results"),
      ...args,
    ],
    { allowFailure: true, env: { PATH: "/nonexistent" } },
  );

test("invalid selections fail before creating trial state", async () => {
  using dir = temp();
  const root = join(dir.root, "unused");
  for (const flag of ["--only", "--skip", "--recheck"]) {
    expect((await harness(root, flag, "typo")).stderr).toContain(
      "Unknown trial",
    );
    expect(existsSync(root)).toBe(false);
  }
});

test("offline recheck preserves mixed revisions and needs no checkout, shims or credentials", async () => {
  using dir = temp();
  mkdirSync(join(dir.root, "observations"));
  const checkout = integrity(snapshot, snapshot, []);
  const stored = {
    checkout,
    observation: draft().observation,
    checkContext: context,
  };
  writeFileSync(
    join(dir.root, "observations", "original.json"),
    JSON.stringify(stored),
  );
  const record = {
    id: "feature",
    attemptId: "original",
    factoryCommit: "abc",
    codexVersion: "1",
    issue: { ...issue, url: issue.html_url },
    checkout,
    runs: [],
    interventions: [],
    pullRequests: [],
    assertions: [],
    expected: "draft",
    elapsedMs: 0,
    passed: false,
  };
  writeFileSync(
    join(dir.root, "trials.json"),
    JSON.stringify([
      record,
      { ...record, id: "closed", factoryCommit: "def", passed: true },
    ]),
  );
  const result = await harness(dir.root, "--recheck", "feature");
  expect(result.status).toBe(0);
  const summary = await Bun.file(
    join(dir.root, "results", "SUMMARY.md"),
  ).text();
  expect(summary).toContain("mixed revisions");
  expect(summary).toContain("Factory commit: `abc` · Codex 1");
  expect(summary).toContain("Factory commit: `def`");
});

test("public evidence strips credentials from nested strings before JSON and Markdown rendering", () => {
  const value = {
    secret: "hidden",
    output: [
      "Authorization: Bearer hidden",
      "GH_TOKEN=hidden",
      "https://user:hidden@github.com",
      "ghp_hidden123456789",
      '{"api_key":"hidden"}',
      "-----BEGIN PRIVATE KEY-----\nhidden\n-----END PRIVATE KEY-----",
    ],
    usage: { input_tokens: 123 },
  };
  const clean = publicEvidence(value, "/trial");
  expect(JSON.stringify(clean)).not.toContain("hidden");
  expect(clean.usage).toEqual(value.usage);
});
