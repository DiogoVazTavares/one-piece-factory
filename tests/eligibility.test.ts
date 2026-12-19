import { afterAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const temporary = await mkdtemp(join(tmpdir(), "one-piece-eligibility-"));
const launcher = resolve(import.meta.dir, "../bin/one-piece");
afterAll(() => rm(temporary, { recursive: true, force: true }));
const url = "https://github.com/example/project";
const repository = { nameWithOwner: "example/project", url };
const submitted = (extra = {}) => ({
  number: 42,
  title: "A feature",
  html_url: `${url}/issues/42`,
  state: "open",
  issue_dependencies_summary: { total_blocked_by: 0 },
  ...extra,
});
const dependency = (number: number, state = "closed") => ({
  number,
  state,
  title: "Prerequisite",
  html_url: `${url}/issues/${number}`,
});
const pr = (state = "OPEN", isDraft = false) => ({
  number: 9,
  state,
  isDraft,
  url: `${url}/pull/9`,
});
const prs = (nodes: unknown[] = [], next: string | null = null) => ({
  data: {
    repository: {
      issue: {
        closedByPullRequestsReferences: {
          nodes,
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    },
  },
});
type Reply = {
  kind: string;
  value?: unknown;
  raw?: string;
  status?: number;
  stderr?: string;
};
const repoReply: Reply = { kind: "repo", value: repository };
const issueReply = (extra = {}): Reply => ({
  kind: "issue",
  value: submitted(extra),
});
const depsReply = (value: unknown = [[]]): Reply => ({ kind: "deps", value });
const reference = (source: unknown) => ({
  __typename: "CrossReferencedEvent",
  source,
});
const refs = (nodes: unknown[] = [], next: string | null = null) => ({
  data: {
    repository: {
      issue: {
        timelineItems: {
          nodes,
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    },
  },
});
const refsReply = (value: unknown = refs()): Reply => ({ kind: "refs", value });
const prReply = (value: unknown = prs()): Reply => ({ kind: "prs", value });

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw new Error(stderr);
  return stdout;
}
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      result[`${entry.name}/`] = "directory";
      for (const [name, content] of Object.entries(await snapshot(path)))
        result[`${entry.name}/${name}`] = content;
    } else result[entry.name] = (await readFile(path)).toString("base64");
  }
  return result;
}
async function exercise(
  replies: Reply[],
  options: {
    outside?: boolean;
    nested?: boolean;
    environment?: Record<string, string>;
  } = {},
) {
  // Most existing cases finish with a valid closing-PR response. Supply the
  // additional reference query unless a case provides its own reference pages.
  const last = replies.at(-1);
  const finalResponse = last?.value as
    (ReturnType<typeof prs> & { errors?: unknown }) | undefined;
  if (last?.kind === "prs" && finalResponse && !finalResponse.errors) {
    const connection =
      finalResponse.data?.repository?.issue?.closedByPullRequestsReferences;
    if (
      connection?.pageInfo?.hasNextPage === false &&
      connection.nodes.every((node) => {
        const state = (node as { state?: unknown } | null)?.state;
        return (
          typeof state === "string" &&
          ["OPEN", "CLOSED", "MERGED"].includes(state)
        );
      })
    )
      replies = [...replies, refsReply()];
  }
  const fixture = await mkdtemp(join(temporary, "case-"));
  const checkout = join(fixture, "checkout");
  const bin = join(fixture, "bin");
  await mkdir(checkout);
  await mkdir(bin);
  if (!options.outside) {
    await git(checkout, "init", "--quiet");
    await git(checkout, "config", "user.name", "Fixture");
    await git(checkout, "config", "user.email", "fixture@example.test");
    await writeFile(join(checkout, "tracked.txt"), "base\n");
    await git(checkout, "add", "tracked.txt");
    await git(
      checkout,
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "initial",
    );
    await writeFile(join(checkout, "tracked.txt"), "staged\n");
    await git(checkout, "add", "tracked.txt");
    await writeFile(join(checkout, "tracked.txt"), "unstaged\n");
    await writeFile(join(checkout, "untracked.txt"), "preserve me\n");
  }
  await mkdir(join(checkout, "nested"));
  const log = join(fixture, "calls.jsonl");
  await writeFile(log, "");
  const fake = join(bin, "gh");
  // Responses and invocation logs live outside the target checkout. The fake
  // rejects unexpected commands, so tests never contact GitHub or mutate it.
  await writeFile(
    fake,
    `#!${process.execPath} --no-env-file
import { readFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const replies = ${JSON.stringify(replies)};
const index = readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).length;
appendFileSync(log, JSON.stringify(args) + '\\n');
const reply = replies[index];
const kind = args[0] === 'repo' ? 'repo' : args.includes('graphql') ? (args.some(a => a.includes('timelineItems(')) ? 'refs' : 'prs') : args.some(a => a.includes('/dependencies/')) ? 'deps' : 'issue';
if (!reply || kind !== reply.kind || process.env.GH_REPO || process.env.GIT_DIR) process.exit(90);
for (const [name, value] of Object.entries(${JSON.stringify(options.environment ?? {})})) {
  if (process.env[name] !== value) process.exit(91);
}
if (reply.raw !== undefined) process.stdout.write(reply.raw); else console.log(JSON.stringify(reply.value));
console.error(reply.stderr ?? 'PRIVATE_DIAGNOSTIC_TOKEN');
process.exit(reply.status ?? 0);
`,
  );
  await chmod(fake, 0o755);
  const codex = join(bin, "codex");
  await writeFile(
    codex,
    `#!/bin/sh\ntouch '${join(checkout, "unexpected-codex")}'\nexit 99\n`,
  );
  await chmod(codex, 0o755);
  const before = await snapshot(checkout);
  const child = Bun.spawn([launcher, "run", "42", "--restart", "--verbose"], {
    cwd: options.nested ? join(checkout, "nested") : checkout,
    env: {
      ...process.env,
      ...options.environment,
      PATH: `${bin}:${process.env.PATH}`,
      GH_REPO: "wrong/repository",
      GIT_DIR: "/does-not-exist",
      ONE_PIECE_HOME: join(fixture, "home"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(await snapshot(checkout)).toEqual(before);
  expect(stderr).not.toContain("PRIVATE_DIAGNOSTIC_TOKEN");
  const calls = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.length).toBe(replies.length);
  return { status, stdout, stderr, calls };
}

test("eligible from a nested dirty checkout with closed dependencies and historical PRs", async () => {
  const result = await exercise(
    [
      repoReply,
      issueReply({ issue_dependencies_summary: { total_blocked_by: 1 } }),
      depsReply([[dependency(1)]]),
      prReply(prs([pr("CLOSED"), pr("MERGED")])),
    ],
    { nested: true },
  );
  expect(result.stdout).toContain(`Eligible: ${url}/issues/42`);
  // This fixture has no GitHub remote, so workspace setup stops after eligibility.
  expect(result.stderr).toContain(
    `No Git remote in the checkout points to ${url}`,
  );
  expect(result.status).toBe(1);
  expect(result.calls[0]).toEqual([
    "repo",
    "view",
    "--json",
    "nameWithOwner,url",
  ]);
  expect(result.calls[1]).toEqual([
    "api",
    "--hostname",
    "github.com",
    "repos/example/project/issues/42",
  ]);
  expect(result.calls[2]).toEqual([
    "api",
    "--hostname",
    "github.com",
    "repos/example/project/issues/42/dependencies/blocked_by?per_page=100",
    "--paginate",
    "--slurp",
  ]);
  expect(result.calls[3]).toContain("number=42");
  expect(result.calls[3]).toContain("owner=example");
  expect(result.calls[3]).toContain("name=project");
  expect(result.calls[2]).toContain("--paginate");
  expect(result.calls[2]).toContain("--slurp");
  expect(result.calls[3]!.join(" ")).toContain("includeClosedPrs:true");
});

test("eligible with no dependencies or PRs", async () => {
  expect(
    (await exercise([repoReply, issueReply(), depsReply(), prReply()])).stdout,
  ).toContain("Eligible:");
});

const cases: [string, Reply[], string[]][] = [
  ["outside checkout", [], ["Git checkout"]],
  [
    "inaccessible repository",
    [{ kind: "repo", status: 1 }],
    ["remote", "gh auth status"],
  ],
  ["malformed repository", [{ kind: "repo", value: {} }], ["repository"]],
  [
    "missing issue",
    [repoReply, { kind: "issue", status: 1 }],
    [`${url}/issues/42`, "exists"],
  ],
  [
    "PR submitted as issue",
    [repoReply, issueReply({ pull_request: {} })],
    ["is a pull request", "Submit an issue number"],
  ],
  [
    "closed issue",
    [repoReply, issueReply({ state: "closed" })],
    ["closed", `${url}/issues/42`],
  ],
  [
    "open blocker",
    [
      repoReply,
      issueReply({ issue_dependencies_summary: { total_blocked_by: 1 } }),
      depsReply([[dependency(7, "open")]]),
    ],
    ["blocked", `${url}/issues/7`],
  ],
  [
    "unreadable dependencies",
    [repoReply, issueReply(), { kind: "deps", status: 1 }],
    ["dependencies", `${url}/issues/42`],
  ],
  [
    "hidden dependency",
    [
      repoReply,
      issueReply({ issue_dependencies_summary: { total_blocked_by: 1 } }),
      depsReply(),
    ],
    ["all dependencies"],
  ],
  [
    "unknown dependency state",
    [
      repoReply,
      issueReply({ issue_dependencies_summary: { total_blocked_by: 1 } }),
      depsReply([[dependency(1, "unknown")]]),
    ],
    ["all dependencies"],
  ],
  [
    "missing dependency count",
    [repoReply, issueReply({ issue_dependencies_summary: {} })],
    ["Cannot verify dependencies", "dependency summary"],
  ],
  [
    "invalid JSON",
    [repoReply, issueReply(), { kind: "deps", raw: "not-json" }],
    ["invalid JSON", "dependencies"],
  ],
  [
    "draft PR",
    [repoReply, issueReply(), depsReply(), prReply(prs([pr("OPEN", true)]))],
    ["Active pull request", `${url}/pull/9`],
  ],
  [
    "unreadable PRs",
    [repoReply, issueReply(), depsReply(), { kind: "prs", status: 1 }],
    ["associated pull requests"],
  ],
  [
    "partial GraphQL data",
    [
      repoReply,
      issueReply(),
      depsReply(),
      prReply({ ...prs(), errors: [{ message: "denied" }] }),
    ],
    ["associated pull requests"],
  ],
  [
    "malformed GraphQL data",
    [
      repoReply,
      issueReply(),
      depsReply(),
      prReply({ data: { repository: null } }),
    ],
    ["associated pull requests"],
  ],
  [
    "blocker on later REST page",
    [
      repoReply,
      issueReply({ issue_dependencies_summary: { total_blocked_by: 2 } }),
      depsReply([[dependency(1)], [dependency(2, "open")]]),
    ],
    [`${url}/issues/2`],
  ],
  [
    "PR on later GraphQL page",
    [
      repoReply,
      issueReply(),
      depsReply(),
      prReply(prs([pr("CLOSED")], "next")),
      prReply(prs([pr()])),
    ],
    [`${url}/pull/9`],
  ],
  [
    "unknown PR state",
    [repoReply, issueReply(), depsReply(), prReply(prs([pr("UNKNOWN")]))],
    ["associated pull requests"],
  ],
  [
    "repeated pagination cursor",
    [
      repoReply,
      issueReply(),
      depsReply(),
      prReply(prs([], "next")),
      prReply(prs([], "next")),
    ],
    ["associated pull requests"],
  ],
];
for (const [name, replies, fragments] of cases) {
  test(`rejects ${name} without changing any checkout file`, async () => {
    const result = await exercise(replies, {
      outside: name === "outside checkout",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("Eligible:");
    for (const fragment of fragments) expect(result.stderr).toContain(fragment);
    expect(result.stderr).toContain("No work was started.");
    if (name === "PR on later GraphQL page")
      expect(result.calls.some((call) => call.includes("endCursor=next"))).toBe(
        true,
      );
  });
}

for (const [name, nodes] of [
  ["Refs reference", [reference({ ...pr(), __typename: "PullRequest" })]],
  [
    "non-default branch reference",
    [reference({ ...pr(), __typename: "PullRequest" })],
  ],
  [
    "draft reference",
    [reference({ ...pr("OPEN", true), __typename: "PullRequest" })],
  ],
] as const) {
  test(`rejects an open PR via ${name}`, async () => {
    const result = await exercise([
      repoReply,
      issueReply(),
      depsReply(),
      prReply(),
      refsReply(refs([...nodes])),
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${url}/pull/9`);
    expect(result.stdout).not.toContain("Eligible:");
  });
}

test("deduplicates manually linked and referenced PRs across timeline pages", async () => {
  const node = reference({ ...pr(), __typename: "PullRequest" });
  const result = await exercise([
    repoReply,
    issueReply(),
    depsReply(),
    prReply(prs([pr()])),
    refsReply(refs([node], "later")),
    refsReply(refs([node])),
  ]);
  expect(result.stderr.split(`${url}/pull/9`).length - 1).toBe(1);
  expect(result.calls.at(-1)).toContain("endCursor=later");
});

test("allows historical PR references and mentions from other issues", async () => {
  const result = await exercise([
    repoReply,
    issueReply(),
    depsReply(),
    prReply(),
    refsReply(
      refs([
        reference({ ...pr("CLOSED"), __typename: "PullRequest" }),
        reference({ ...pr("MERGED"), __typename: "PullRequest" }),
        reference({ __typename: "Issue" }),
      ]),
    ),
  ]);
  expect(result.stdout).toContain("Eligible:");
});

for (const value of [
  { data: { repository: { issue: { timelineItems: null } } } },
  { ...refs(), errors: [{ message: "PRIVATE_DIAGNOSTIC_TOKEN" }] },
  refs([reference(null)]),
]) {
  test("rejects incomplete or unreadable timeline references", async () => {
    const result = await exercise([
      repoReply,
      issueReply(),
      depsReply(),
      prReply(),
      refsReply(value),
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("Eligible:");
    expect(result.stderr).toContain("associated pull requests");
  });
}

test("rejects repeated timeline cursors", async () => {
  const result = await exercise([
    repoReply,
    issueReply(),
    depsReply(),
    prReply(),
    refsReply(refs([], "same")),
    refsReply(refs([], "same")),
  ]);
  expect(result.stderr).toContain("associated pull requests");
  expect(result.stdout).not.toContain("Eligible:");
});

test("preserves caller network configuration without checkout overrides", async () => {
  const environment = Object.fromEntries(
    [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
    ].map((name) => [name, `network-${name}`]),
  );
  const result = await exercise(
    [repoReply, issueReply(), depsReply(), prReply()],
    { environment },
  );
  expect(result.stdout).toContain("Eligible:");
});

for (const [diagnostic, expected] of [
  [
    "gh: Not Found (HTTP 404)",
    "does not exist or your account cannot access it",
  ],
  ["gh: Bad credentials (HTTP 401)", "authentication failed"],
  ["gh: API rate limit exceeded (HTTP 403)", "rate limit reached"],
  ["gh: Forbidden (HTTP 403)", "denied access"],
  ["proxyconnect tcp: connection refused", "Network connection failed"],
  [
    "x509: certificate signed by unknown authority",
    "TLS certificate verification failed",
  ],
  ["unrecognized diagnostic", "exited with status 1"],
] as const) {
  test(`reports sanitized failure category: ${expected}`, async () => {
    const result = await exercise([
      repoReply,
      {
        kind: "issue",
        status: 1,
        stderr: `${diagnostic} PRIVATE_DIAGNOSTIC_TOKEN`,
      },
    ]);
    expect(result.stderr).toContain(expected);
    expect(result.stdout).not.toContain("Eligible:");
  });
}
