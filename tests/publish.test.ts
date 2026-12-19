import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EligibilityError, type IssueComment } from "../src/eligibility";
import { implementIssue } from "../src/implement";
import {
  attributionPreference,
  PublicationError,
  publishCandidate,
} from "../src/publish";
import {
  closesIssue,
  pullRequestBody,
  type BodyInput,
} from "../src/draft-body";
import {
  DraftRejected,
  githubCLI,
  summarizeCi,
  type GitHub,
  type PullRequest,
} from "../src/publication-github";
import { loadRun, prepareWorkspace } from "../src/workspace";
import {
  checkoutState,
  commit,
  eligible,
  git,
  installFakeCodex,
  preparedRun,
  SESSION,
  url,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-publish-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

const FILES = {
  "total.sh": "echo $(( $1 + $2 + 1 ))\n",
  "check.sh":
    'for t in tests/*.sh; do sh "$t" || exit 1; done\necho "all tests passed"\n',
  "tests/number.sh":
    'echo "test: prints a number"\ncase "$(sh total.sh 1 1)" in *[!0-9]*|"") exit 1;; esac\n',
  "README.md": "A calculator.\n",
};
const EDITS = {
  "total.sh": "echo $(( $1 + $2 ))\n",
  "tests/zero.sh":
    'echo "test: totals start at zero"\ngot=$(sh total.sh 2 3)\n[ "$got" = 5 ] || { echo "Expected 5, received $got"; exit 1; }\n',
};
const BRANCH = "fix/42-zero-total";
const AGENT_BODY = "Totals now start at zero.\n\nCloses #42";
const change = {
  outcome: "change",
  summary: "Totals now start at zero.",
  question: null,
  change_type: "bug_fix",
  branch: BRANCH,
  commit_message: "fix: start totals at zero\n\nCloses #42\n",
  changed_files: [
    { path: "total.sh", reason: "start the sum at zero" },
    { path: "tests/zero.sh", reason: "regression test" },
  ],
  setup: [],
  checks: [
    {
      command: "sh check.sh",
      purpose: "full test suite",
      kind: "repository",
      test_marker: null,
    },
  ],
  regression: {
    test: "tests/zero.sh",
    command: "sh tests/zero.sh",
    test_files: ["tests/zero.sh"],
    expected_failure: "Expected 5, received 6",
    test_marker: "test: totals start at zero",
    failure_marker: "Expected 5, received 6",
  },
  evidence: [{ command: "sh check.sh", observed: "all tests passed" }],
  self_review: "Only the initial value changed.",
  risks: ["Callers relying on the old offset change behavior."],
  pull_request: { title: "fix: start totals at zero", body: AGENT_BODY },
};
const events = [
  { type: "thread.started", thread_id: SESSION },
  {
    type: "item.completed",
    item: { id: "item_9", type: "agent_message", text: JSON.stringify(change) },
  },
  {
    type: "turn.completed",
    usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
  },
];
const COMMENTS: IssueComment[] = [
  {
    author: "maintainer",
    createdAt: "2026-12-18T00:00:00Z",
    body: "Totals must start at zero.",
  },
];

type FakeOptions = {
  /** Create the draft, then fail as if the response were lost. */
  loseResponse?: boolean;
  /** Fail this many creation attempts before creating anything. */
  failFirst?: number;
  snapshot?: Partial<typeof eligible.snapshot>;
  comments?: IssueComment[];
  recheck?: () => never;
  activePullRequests?: string[];
  /** Leave a newly created draft out of this many branch listings, as GitHub's index can lag. */
  lag?: number;
};

/** An in-memory GitHub whose pull requests point at what the bare remote actually holds. */
function fakeGitHub(remote: string, options: FakeOptions = {}) {
  const pullRequests: PullRequest[] = [];
  const created: { title: string; body: string; head: string; base: string }[] =
    [];
  let failures = options.failFirst ?? 0;
  let hidden = 0;
  const github: GitHub = {
    async recheckIssue() {
      options.recheck?.();
      const active = pullRequests
        .filter((pr) => pr.state === "open")
        .map((pr) => pr.url);
      return {
        snapshot: { ...eligible.snapshot, ...options.snapshot },
        activePullRequests: [...active, ...(options.activePullRequests ?? [])],
      };
    },
    readComments: async () => options.comments ?? COMMENTS,
    async pullRequestsForBranch(_, branch) {
      if (hidden > 0) {
        hidden--;
        return [];
      }
      return pullRequests
        .filter((pr) => pr.headRef === branch)
        .map((pr) => ({ ...pr }));
    },
    async pullRequest(_, number) {
      const pr = pullRequests.find((entry) => entry.number === number);
      if (!pr) throw new Error("not found");
      return { ...pr };
    },
    async createDraft(_, request) {
      created.push(request);
      if (failures > 0) {
        failures--;
        throw new DraftRejected("request rejected");
      }
      const headSha = await git(
        remote,
        "rev-parse",
        `refs/heads/${request.head}`,
      );
      const number = pullRequests.length + 1;
      const pr: PullRequest = {
        number,
        url: `${url}/pull/${number}`,
        state: "open",
        draft: true,
        headRef: request.head,
        headSha,
        headRepository: "example/project",
        baseRef: request.base,
      };
      pullRequests.push(pr);
      hidden = options.lag ?? 0;
      if (options.loseResponse)
        throw new Error("connection reset after the request was sent");
      return { ...pr };
    },
    closingIssues: async () => ["example/project#42"],
    ciState: async () => ({
      state: "pending",
      total: 2,
      pending: 1,
      failing: 0,
    }),
  };
  return { github, pullRequests, created };
}

/** A run whose candidate passed the factory's verification, ready to publish. */
async function verifiedRun(
  dependencies: typeof eligible.snapshot.dependencies = [],
  files: Record<string, string> = {},
) {
  const f = await preparedRun(temporary, { files: { ...FILES, ...files } });
  if (dependencies.length)
    await writeFile(
      f.run.issue.snapshot,
      JSON.stringify({ ...eligible.snapshot, dependencies }),
    );
  const fake = await installFakeCodex(f.root, { edits: EDITS, events });
  const result = await implementIssue(f.run, {
    home: f.home,
    policy: { codex: fake.codex, codexHome: fake.codexHome },
    readComments: async () => COMMENTS,
  });
  if (
    result.outcome !== "candidate" ||
    result.verification.outcome !== "verified"
  )
    throw new Error("expected a verified candidate");
  return { ...f, commit: result.run.candidate!.commit, runId: f.run.runId };
}

/** Publication without pauses between looks at the stand-in GitHub. */
const publish = (
  runId: string,
  options: Parameters<typeof publishCandidate>[1],
) => publishCandidate(runId, { reconcileDelayMs: 0, ...options });

const remoteBranches = async (remote: string) =>
  (
    await git(
      remote,
      "for-each-ref",
      "--format=%(refname:strip=2) %(objectname)",
      "refs/heads",
    )
  )
    .split("\n")
    .sort();

test(
  "pushes only the verified commit and confirms one linked draft with the factory's evidence",
  async () => {
    const f = await verifiedRun();
    const fake = fakeGitHub(f.remote);
    const result = await publish(f.runId, {
      home: f.home,
      github: fake.github,
    });

    expect(await git(f.remote, "rev-parse", `refs/heads/${BRANCH}`)).toBe(
      f.commit,
    );
    expect(fake.pullRequests).toHaveLength(1);
    expect(result.pullRequest).toEqual({ number: 1, url: `${url}/pull/1` });
    expect(result.reconciled).toEqual({ push: false, pullRequest: false });
    expect(result).toMatchObject({
      testedBase: f.run.base.commit,
      currentBase: f.run.base.commit,
      linked: true,
      ci: { state: "pending" },
    });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

    const [request] = fake.created;
    expect(request).toMatchObject({
      title: "fix: start totals at zero",
      head: BRANCH,
      base: "main",
    });
    const body = request!.body;
    expect(body.startsWith(AGENT_BODY)).toBe(true);
    expect(body.match(/Closes #42/g)).toHaveLength(1);
    for (const text of [
      "## Independent verification",
      `\`${f.commit}\``,
      `\`${f.run.base.commit}\``,
      "Regression test `tests/zero.sh` (`sh tests/zero.sh`): failed as expected (exit 1) on the original code with only the test changes; passed (exit 0) on the candidate.",
      "Repository check `sh check.sh`: passed (exit 0).",
      "### Not independently verified",
      "- Callers relying on the old offset change behavior.",
      "Self-reviewed by the agent only. No independent review has taken place.",
      `<sub>Opened by One Piece Factory · run \`${f.runId}\`</sub>`,
    ])
      expect(body).toContain(text);
    expect(body).not.toContain("[!NOTE]");

    // The record is published, and the clean, fully pushed workspace and the factory's refs are gone.
    const run = await loadRun(f.runId, { home: f.home });
    expect(run.state).toBe("published");
    await expect(
      prepareWorkspace(eligible, {
        home: f.home,
        cwd: f.checkout,
        restart: true,
      }),
    ).rejects.toThrow(result.pullRequest.url);
    if (run.state !== "published") throw new Error("expected a published run");
    expect(run.publication).toMatchObject({
      branch: BRANCH,
      commit: f.commit,
      pullRequest: result.pullRequest,
      attribution: true,
      workspaceRemoved: true,
    });
    expect(result.cleanup).toEqual({
      removed: true,
      detail: `removed ${run.workspace.path}`,
    });
    expect(existsSync(run.workspace.path)).toBe(false);
    expect(await git(f.checkout, "for-each-ref", "refs/one-piece")).toBe("");
    expect(await checkoutState(f.checkout, [BRANCH])).toEqual(f.before);
  },
  SLOW,
);

test(
  "a lost response after GitHub created the draft is reconciled without a duplicate",
  async () => {
    const f = await verifiedRun();
    const fake = fakeGitHub(f.remote, { loseResponse: true });
    const result = await publish(f.runId, {
      home: f.home,
      github: fake.github,
    });
    expect(fake.created).toHaveLength(1);
    expect(fake.pullRequests).toHaveLength(1);
    expect(result.reconciled.pullRequest).toBe(true);
    expect(result.pullRequest.url).toBe(`${url}/pull/1`);
    expect((await loadRun(f.runId, { home: f.home })).state).toBe("published");

    // GitHub's listing can trail the creation; the factory looks again before retrying.
    const g = await verifiedRun();
    const lagging = fakeGitHub(g.remote, { loseResponse: true, lag: 2 });
    const later = await publish(g.runId, {
      home: g.home,
      github: lagging.github,
    });
    expect(lagging.created).toHaveLength(1);
    expect(lagging.pullRequests).toHaveLength(1);
    expect(later.reconciled.pullRequest).toBe(true);
  },
  SLOW,
);

test(
  "a creation that plainly failed is retried once after checking GitHub",
  async () => {
    const f = await verifiedRun();
    const retried = fakeGitHub(f.remote, { failFirst: 1 });
    const result = await publish(f.runId, {
      home: f.home,
      github: retried.github,
    });
    expect(retried.created).toHaveLength(2);
    expect(retried.pullRequests).toHaveLength(1);
    expect(result.reconciled.pullRequest).toBe(false);

    const g = await verifiedRun();
    const failing = fakeGitHub(g.remote, { failFirst: 2 });
    const error = await publish(g.runId, {
      home: g.home,
      github: failing.github,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(PublicationError);
    expect(error.message).toContain(
      `Branch ${BRANCH} was pushed at the verified commit; no draft pull request was confirmed.`,
    );
    expect(failing.created).toHaveLength(2);
    expect(failing.pullRequests).toHaveLength(0);
    const run = await loadRun(g.runId, { home: g.home });
    expect(run).toMatchObject({
      state: "failed",
      lastCompletedStep: "pushed the verified branch",
      failure: { step: "opening the draft pull request" },
    });
    expect(existsSync(run.workspace.path)).toBe(true);
  },
  SLOW,
);

test(
  "a branch already pushed at the verified commit is not pushed again, and an existing draft is reused",
  async () => {
    const f = await verifiedRun();
    // As if an earlier push and draft creation succeeded but their responses were lost.
    await git(
      f.checkout,
      "push",
      "--quiet",
      f.remote,
      `${f.commit}:refs/heads/${BRANCH}`,
    );
    const fake = fakeGitHub(f.remote);
    fake.pullRequests.push({
      number: 7,
      url: `${url}/pull/7`,
      state: "open",
      draft: true,
      headRef: BRANCH,
      headSha: f.commit,
      headRepository: "example/project",
      baseRef: "main",
    });
    const result = await publish(f.runId, {
      home: f.home,
      github: fake.github,
    });
    expect(result.reconciled).toEqual({ push: true, pullRequest: true });
    expect(result.pullRequest.number).toBe(7);
    expect(fake.created).toHaveLength(0);
  },
  SLOW,
);

test(
  "stops before pushing when the remote branch, an existing draft or another pull request conflicts",
  async () => {
    const f = await verifiedRun();
    const other = await git(f.remote, "rev-parse", "refs/heads/main");
    await git(
      f.checkout,
      "push",
      "--quiet",
      f.remote,
      `${other}:refs/heads/${BRANCH}`,
    );
    const fake = fakeGitHub(f.remote);
    const error = await publish(f.runId, {
      home: f.home,
      github: fake.github,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(PublicationError);
    expect(error.message).toContain(
      `Branch ${BRANCH} already exists on remote origin at ${other}, not the verified commit. Nothing was overwritten.`,
    );
    expect(await git(f.remote, "rev-parse", `refs/heads/${BRANCH}`)).toBe(
      other,
    );
    expect(fake.created).toHaveLength(0);
    expect(await loadRun(f.runId, { home: f.home })).toMatchObject({
      state: "failed",
      failure: { step: "checking existing pull requests" },
    });

    const g = await verifiedRun();
    const closed = fakeGitHub(g.remote);
    closed.pullRequests.push({
      number: 3,
      url: `${url}/pull/3`,
      state: "closed",
      draft: true,
      headRef: BRANCH,
      headSha: g.commit,
      headRepository: "example/project",
      baseRef: "main",
    });
    expect(
      (
        await publish(g.runId, { home: g.home, github: closed.github }).catch(
          (e) => e,
        )
      ).message,
    ).toContain(
      `Pull request ${url}/pull/3 for branch ${BRANCH} is already closed. Nothing was pushed.`,
    );

    const h = await verifiedRun();
    const competing = fakeGitHub(h.remote, {
      activePullRequests: [`${url}/pull/9`],
    });
    expect(
      (
        await publish(h.runId, {
          home: h.home,
          github: competing.github,
        }).catch((e) => e)
      ).message,
    ).toContain(
      `Another active pull request now references the issue: ${url}/pull/9.`,
    );
    expect(await remoteBranches(h.remote)).not.toContainEqual(
      expect.stringContaining(BRANCH),
    );
  },
  SLOW,
);

test(
  "stops before pushing when the issue's requirements changed or it lost eligibility",
  async () => {
    const cases: [FakeOptions, string][] = [
      [
        { snapshot: { body: "Totals must start at two." } },
        "The issue changed after the agent started: its description changed.",
      ],
      [{ snapshot: { title: "Another feature" } }, "its title changed"],
      [
        {
          comments: [
            ...COMMENTS,
            {
              author: "maintainer",
              createdAt: "2026-12-19T00:00:00Z",
              body: "Actually, start at two.",
            },
          ],
        },
        "1 comment was added or edited",
      ],
      [
        {
          recheck: () => {
            throw new EligibilityError("Issue is closed.");
          },
        },
        "The issue is no longer eligible: Issue is closed.",
      ],
    ];
    for (const [options, message] of cases) {
      const f = await verifiedRun();
      const fake = fakeGitHub(f.remote, options);
      const error = await publish(f.runId, {
        home: f.home,
        github: fake.github,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(PublicationError);
      expect(error.message).toContain(message);
      expect(error.step).toBe("rechecking the issue");
      expect(await remoteBranches(f.remote)).toEqual([
        `main ${f.run.base.commit}`,
      ]);
      expect(fake.created).toHaveLength(0);
      const run = await loadRun(f.runId, { home: f.home });
      expect(run.state).toBe("failed");
      expect(existsSync(run.workspace.path)).toBe(true);
    }
  },
  SLOW * 2,
);

test(
  "discloses a newer default branch the candidate merges onto, and stops on a conflict",
  async () => {
    const f = await verifiedRun();
    const advanced = await commit(
      f.seed,
      "README.md",
      "A calculator that adds.\n",
      "docs: describe the calculator",
    );
    await git(f.seed, "push", "--quiet", f.remote, "main");
    const fake = fakeGitHub(f.remote);
    const result = await publish(f.runId, {
      home: f.home,
      github: fake.github,
    });
    expect(result).toMatchObject({
      testedBase: f.run.base.commit,
      currentBase: advanced,
    });
    const body = fake.created[0]!.body;
    expect(body).toContain(
      `> \`main\` advanced to \`${advanced}\` after the base was recorded. The candidate merges onto it without conflicts, but these checks ran against \`${f.run.base.commit}\` only. Nothing was rebased.`,
    );
    expect(body).toContain("- The candidate combined with the newer `main`.");
    // The pushed branch is the verified commit, not a rebase onto the newer base.
    expect(await git(f.remote, "rev-parse", `refs/heads/${BRANCH}`)).toBe(
      f.commit,
    );

    const g = await verifiedRun();
    const conflicting = await commit(
      g.seed,
      "total.sh",
      "echo $(( $1 + $2 + 2 ))\n",
      "fix: another offset",
    );
    await git(g.seed, "push", "--quiet", g.remote, "main");
    const error = await publish(g.runId, {
      home: g.home,
      github: fakeGitHub(g.remote).github,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(PublicationError);
    expect(error.message).toBe(
      `main advanced from ${g.run.base.commit} to ${conflicting}, and the verified commit ${g.commit} does not merge onto it without conflicts. Nothing was rebased or pushed.`,
    );
    expect(await remoteBranches(g.remote)).toEqual([`main ${conflicting}`]);
    expect(
      await git(
        g.checkout,
        "for-each-ref",
        "--format=%(refname)",
        "refs/one-piece",
      ),
    ).not.toContain("/latest");
  },
  SLOW,
);

test(
  "refuses a run without a verified commit, or whose branch moved after verification",
  async () => {
    const f = await preparedRun(temporary, { files: FILES });
    const error = await publish(f.run.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(PublicationError);
    expect(error.message).toContain("has no verified candidate commit");

    const g = await verifiedRun();
    const workspace = (await loadRun(g.runId, { home: g.home })).workspace.path;
    await git(
      workspace,
      "-c",
      "user.name=x",
      "-c",
      "user.email=x@example.test",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "unverified",
    );
    const moved = await publish(g.runId, {
      home: g.home,
      github: fakeGitHub(g.remote).github,
    }).catch((e) => e);
    expect(moved.message).toContain("has no verified candidate commit");
    expect(await remoteBranches(g.remote)).toEqual([
      `main ${g.run.base.commit}`,
    ]);
  },
  SLOW,
);

test(
  "keeps a workspace with unpublished changes and reports it",
  async () => {
    const f = await verifiedRun();
    const workspace = (await loadRun(f.runId, { home: f.home })).workspace.path;
    await writeFile(join(workspace, "notes.txt"), "not published\n");
    const result = await publish(f.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    });
    expect(result.cleanup).toEqual({
      removed: false,
      detail: `retained ${workspace}: it has changes that were not published`,
    });
    expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
    const run = await loadRun(f.runId, { home: f.home });
    expect(run).toMatchObject({
      state: "published",
      lastCompletedStep: "confirmed the draft pull request",
      publication: { workspaceRemoved: false },
    });
  },
  SLOW,
);

test(
  "the footer follows the default, then global and repository preferences, then --no-attribution",
  async () => {
    const home = await mkdtemp(join(temporary, "preferences-"));
    const { repository } = eligible;
    const set = (config: unknown) =>
      writeFile(join(home, "config.json"), JSON.stringify(config));
    expect(await attributionPreference(home, repository)).toBe(true);
    expect(await attributionPreference(home, repository, true)).toBe(false);
    await set({ attribution: false });
    expect(await attributionPreference(home, repository)).toBe(false);
    await set({
      attribution: false,
      repositories: {
        "GitHub.com/Example/Project": { attribution: true },
        "github.com/example/other": { attribution: false },
      },
    });
    expect(await attributionPreference(home, repository)).toBe(true);
    expect(await attributionPreference(home, repository, true)).toBe(false);
    await set({
      attribution: true,
      repositories: { "github.com/example/project": { attribution: false } },
    });
    expect(await attributionPreference(home, repository)).toBe(false);
    for (const invalid of [
      [],
      { attribution: "no" },
      { repositories: { "github.com/example/project": { attribution: 0 } } },
    ]) {
      await set(invalid);
      await expect(attributionPreference(home, repository)).rejects.toThrow(
        "preferences",
      );
    }

    const f = await verifiedRun();
    const fake = fakeGitHub(f.remote);
    const result = await publish(f.runId, {
      home: f.home,
      github: fake.github,
      noAttribution: true,
    });
    expect(result.run.publication.attribution).toBe(false);
    const body = fake.created[0]!.body;
    expect(body).not.toContain("One Piece Factory");
    expect(body).not.toContain(f.runId);
    // The evidence stays in the draft and the record.
    expect(body).toContain("## Independent verification");
    expect(existsSync(result.record)).toBe(true);
  },
  SLOW,
);

test("the description links the issue once and keeps commands readable", () => {
  const { repository } = eligible;
  for (const body of [
    "Closes #42",
    "fixes #42.",
    "Resolved: example/project#42",
    `closes ${url}/issues/42`,
  ])
    expect(closesIssue(body, repository, 42)).toBe(true);
  for (const body of [
    "Refs #42",
    "Closes #421",
    "Closes other/project#42",
    "see #42",
  ])
    expect(closesIssue(body, repository, 42)).toBe(false);

  const command = "echo `x` | grep y";
  const verification: BodyInput["verification"] = {
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    regression: null,
    checks: [
      {
        command,
        kind: "acceptance",
        purpose: "match output",
        testMarker: "y",
        result: "failed",
        execution: {
          copy: "candidate",
          step: "check",
          command,
          status: 1,
          signal: null,
          timedOut: false,
          durationMs: 1,
          output: "",
        },
        comparison: null,
        baseExecution: null,
      },
    ],
    agent: { risks: [] },
  };
  const body = pullRequestBody({
    runId: "run",
    repository,
    issue: 42,
    agentBody: "Refs #42\n" + "x".repeat(70_000),
    verification,
    baseBranch: "main",
    currentBase: "a".repeat(40),
    attribution: false,
  });
  expect(body.length).toBeLessThan(65_536);
  expect(body).toContain("Description shortened by the factory");
  expect(body).toContain("\n\nCloses #42\n\n## Independent verification");
  expect(body).toContain(
    "Acceptance check ``echo `x` | grep y``: failed (exit 1).",
  );
  expect(body).toContain("- None reported.");
  const large = {
    runId: "run",
    repository,
    issue: 42,
    agentBody: "x".repeat(59_980) + "\nCloses #42",
    verification: {
      ...verification,
      agent: { risks: Array(4).fill("r".repeat(20_000)) },
    },
    baseBranch: "main",
    currentBase: "a".repeat(40),
    attribution: false,
  };
  const shortened = pullRequestBody(large);
  expect(shortened.length).toBeLessThanOrEqual(65_000);
  expect(shortened).toContain("Risks shortened");
  expect(shortened.match(/Closes #42/g)).toHaveLength(1);
  const check = { ...verification.checks[0]!, command: "x".repeat(2000) };
  expect(() =>
    pullRequestBody({
      ...large,
      verification: {
        ...verification,
        checks: Array.from({ length: 40 }, () => check),
      },
    }),
  ).toThrow("evidence exceeds");
});

test("summarizes CI without waiting for it", () => {
  expect(summarizeCi([], [])).toEqual({
    state: "none",
    total: 0,
    pending: 0,
    failing: 0,
  });
  expect(
    summarizeCi(
      [
        { status: "in_progress", conclusion: null },
        { status: "completed", conclusion: "success" },
      ],
      [],
    ),
  ).toMatchObject({ state: "pending", pending: 1 });
  expect(
    summarizeCi([{ status: "completed", conclusion: "failure" }], ["pending"]),
  ).toMatchObject({ state: "failing", failing: 1, pending: 1 });
  expect(
    summarizeCi([{ status: "completed", conclusion: "skipped" }], ["success"]),
  ).toMatchObject({ state: "passing", total: 2 });
});

test("the GitHub CLI client sends the draft request from a file and reads pull requests for the branch", async () => {
  const root = await mkdtemp(join(temporary, "gh-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const pr = {
    number: 5,
    html_url: `${url}/pull/5`,
    state: "open",
    draft: true,
    merged_at: null,
    head: {
      ref: BRANCH,
      sha: "c".repeat(40),
      repo: { full_name: "example/project" },
    },
    base: { ref: "main" },
  };
  // Records each call, and the request file's contents while it still exists.
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done >> "${root}/calls"
echo --- >> "${root}/calls"
case "$*" in
  *incomplete/check-runs*) echo '[{"total_count":2,"check_runs":[{"status":"completed","conclusion":"success"}]}]';;
  *check-runs*) echo '[{"total_count":2,"check_runs":[{"status":"completed","conclusion":"success"}]},{"total_count":2,"check_runs":[{"status":"completed","conclusion":"failure"}]}]';;
  *status*) echo '[{"total_count":2,"statuses":[{"state":"success"}]},{"total_count":2,"statuses":[{"state":"pending"}]}]';;
  *--input*) if test -f "${root}/failure"; then cat "${root}/failure" >&2; exit 1; fi
    eval "last=\\\${$#}"; cat "$last" > "${root}/request.json"; echo '${JSON.stringify(pr)}';;
  *pulls\\?head=*) echo '[[${JSON.stringify(pr)}]]';;
esac
`,
  );
  await chmod(join(bin, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const github = githubCLI();
    const request = {
      title: "fix: start totals at zero",
      body: "--body @/etc/passwd",
      head: BRANCH,
      base: "main",
    };
    expect(
      await github.createDraft(eligible.repository, request, root),
    ).toMatchObject({
      number: 5,
      draft: true,
      headSha: "c".repeat(40),
      headRepository: "example/project",
    });
    expect(
      JSON.parse(await readFile(join(root, "request.json"), "utf8")),
    ).toEqual({ ...request, draft: true, maintainer_can_modify: true });
    expect(existsSync(join(root, "pull-request.json"))).toBe(false);
    await writeFile(join(root, "failure"), "gh: Validation Failed (HTTP 422)");
    await expect(
      github.createDraft(eligible.repository, request, root),
    ).rejects.toBeInstanceOf(DraftRejected);
    await writeFile(join(root, "failure"), "gh: Server Error (HTTP 502)");
    const ambiguous = await github
      .createDraft(eligible.repository, request, root)
      .catch((error) => error);
    expect(ambiguous).toBeInstanceOf(Error);
    expect(ambiguous).not.toBeInstanceOf(DraftRejected);
    expect(
      await github.pullRequestsForBranch(eligible.repository, BRANCH),
    ).toHaveLength(1);
    expect(await github.ciState(eligible.repository, pr.head.sha)).toEqual({
      state: "failing",
      total: 4,
      failing: 1,
      pending: 1,
    });
    await expect(
      github.ciState(eligible.repository, "incomplete"),
    ).rejects.toThrow("Cannot read the CI state");
    const calls = await readFile(join(root, "calls"), "utf8");
    for (const endpoint of ["check-runs", "status"])
      expect(calls).toContain(`/${endpoint}?per_page=100\n--paginate\n--slurp`);
    expect(calls).toContain("repos/example/project/pulls\n--input\n");
    expect(calls).toContain(
      `repos/example/project/pulls?head=${encodeURIComponent(`example:${BRANCH}`)}&state=all&per_page=100`,
    );
  } finally {
    process.env.PATH = path;
  }
});

test(
  "keeps files ignored only by local exclude rules, which may be private",
  async () => {
    const f = await verifiedRun([], { ".gitignore": "build/\n" });
    await writeFile(
      join(f.checkout, ".git/info/exclude"),
      "private-notes.txt\n",
    );
    const workspace = f.run.workspace.path;
    const notes = join(workspace, "private-notes.txt");
    await writeFile(notes, "unpublished");
    await mkdir(join(workspace, "build"));
    await writeFile(join(workspace, "build", "out.txt"), "generated");
    const result = await publish(f.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    });
    expect(result.cleanup).toEqual({
      removed: false,
      detail: `retained ${workspace}: private-notes.txt is ignored only by local exclude rules and was never published`,
    });
    expect(await readFile(notes, "utf8")).toBe("unpublished");
  },
  SLOW,
);

test(
  "keeps a private file when an unpublished .gitignore change is hidden from status",
  async () => {
    const f = await verifiedRun([], { ".gitignore": "build/\n" });
    const workspace = f.run.workspace.path;
    await git(workspace, "update-index", "--skip-worktree", ".gitignore");
    await writeFile(join(workspace, ".gitignore"), "private-notes.txt\n");
    const notes = join(workspace, "private-notes.txt");
    await writeFile(notes, "unpublished");
    const result = await publish(f.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    });
    expect(result.cleanup.removed).toBe(false);
    expect(result.cleanup.detail).toContain(
      ".gitignore differs from the published commit",
    );
    expect(await readFile(notes, "utf8")).toBe("unpublished");
  },
  SLOW,
);

test(
  "discards output matched by a nested non-ASCII .gitignore path",
  async () => {
    const f = await verifiedRun([], { "計算/.gitignore": "*.pyc\n" });
    const workspace = f.run.workspace.path;
    await writeFile(join(workspace, "計算/test.pyc"), "generated");
    const result = await publish(f.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    });
    expect(result.cleanup).toEqual({
      removed: true,
      detail: `removed ${workspace}, discarding ignored build output: 計算/test.pyc`,
    });
    expect(existsSync(workspace)).toBe(false);
  },
  SLOW,
);

// Running a project's tests leaves output its .gitignore excludes, such as __pycache__ (#33).
test(
  "discards build output the published .gitignore excludes and removes the workspace",
  async () => {
    const f = await verifiedRun([], { ".gitignore": "build/\n__pycache__/\n" });
    const workspace = f.run.workspace.path;
    await mkdir(join(workspace, "build"));
    await writeFile(join(workspace, "build", "out.txt"), "generated");
    await mkdir(join(workspace, "tests", "__pycache__"));
    await writeFile(
      join(workspace, "tests", "__pycache__", "cache.pyc"),
      "cache",
    );
    const result = await publish(f.runId, {
      home: f.home,
      github: fakeGitHub(f.remote).github,
    });
    expect(result.cleanup).toEqual({
      removed: true,
      detail: `removed ${workspace}, discarding ignored build output: build/, tests/__pycache__/`,
    });
    expect(existsSync(workspace)).toBe(false);
    expect(
      (await loadRun(f.runId, { home: f.home })).state === "published",
    ).toBe(true);
  },
  SLOW,
);

test(
  "never repeats an ambiguous creation when listings lag beyond the reconciliation window",
  async () => {
    const f = await verifiedRun();
    const fake = fakeGitHub(f.remote, { loseResponse: true, lag: 3 });
    await expect(
      publish(f.runId, { home: f.home, github: fake.github }),
    ).rejects.toThrow("Draft creation is uncertain");
    expect(fake.created).toHaveLength(1);
    expect(fake.pullRequests).toHaveLength(1);
    expect(await loadRun(f.runId, { home: f.home })).toMatchObject({
      state: "failed",
      failure: { uncertainRemoteEffects: [`draft pull request for ${BRANCH}`] },
    });
    expect(existsSync(f.run.workspace.path)).toBe(true);
  },
  SLOW,
);

test(
  "refuses a PR that changed while confirming the draft",
  async () => {
    const cases: [Partial<PullRequest>, string][] = [
      [{ draft: false }, "is not a draft"],
      [{ headSha: "a".repeat(40) }, "points at"],
      [{ baseRef: "dev" }, "targets dev"],
    ];
    for (const [changes, reason] of cases) {
      const f = await verifiedRun();
      const { github } = fakeGitHub(f.remote);
      const read = github.pullRequest;
      github.pullRequest = async (...args) => ({
        ...(await read(...args)),
        ...changes,
      });
      const error = await publish(f.runId, { home: f.home, github }).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(PublicationError);
      expect(error.message).toContain(reason);
      expect(error.message).not.toContain("exists for the verified commit");
      expect((await loadRun(f.runId, { home: f.home })).state).toBe("failed");
      expect(existsSync(f.run.workspace.path)).toBe(true);
    }
  },
  SLOW * 2,
);

test(
  "requires confirmed linkage, distinguishes unavailable links and tolerates indexing delay",
  async () => {
    for (const mode of ["missing", "unavailable", "delayed"]) {
      const f = await verifiedRun();
      const { github } = fakeGitHub(f.remote);
      let reads = 0;
      github.closingIssues = async () => {
        reads++;
        if (mode === "unavailable") throw new Error("offline");
        return mode === "delayed" && reads === 2 ? ["example/project#42"] : [];
      };
      const result = publish(f.runId, { home: f.home, github });
      if (mode === "delayed") {
        expect((await result).linked).toBe(true);
        expect(reads).toBe(2);
      } else {
        const error = await result.catch((e) => e);
        expect(error.message).toContain(
          mode === "missing"
            ? "does not list issue"
            : "Cannot confirm the link",
        );
        expect(error.message).toContain(`${url}/pull/1`);
        expect((await loadRun(f.runId, { home: f.home })).state).toBe("failed");
        expect(existsSync(f.run.workspace.path)).toBe(true);
      }
    }
  },
  SLOW * 2,
);

test(
  "rechecks the decisions and discussion of a closed cross-repository dependency",
  async () => {
    const dependency = {
      number: 41,
      state: "closed" as const,
      url: "https://github.com/example/other/issues/41",
      title: "Initial value",
      body: "Use zero",
    };
    for (const changes of [
      { title: "New decision" },
      { body: "Use two" },
      {},
    ]) {
      const f = await verifiedRun([dependency]);
      const { github } = fakeGitHub(f.remote, {
        snapshot: { dependencies: [{ ...dependency, ...changes }] },
      });
      github.readComments = async (repo, number) => {
        if (number === 42) return COMMENTS;
        expect(repo.nameWithOwner).toBe("example/other");
        return [{ ...COMMENTS[0]!, body: "Actually use two" }];
      };
      await expect(publish(f.runId, { home: f.home, github })).rejects.toThrow(
        Object.keys(changes).length ? "dependencies changed" : "discussion on",
      );
      expect(await remoteBranches(f.remote)).toEqual([
        `main ${f.run.base.commit}`,
      ]);
    }
  },
  SLOW * 2,
);
