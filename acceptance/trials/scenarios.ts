// The controlled trials, in the order they run. Each consumes its own fixture issue from
// acceptance/setup.py, except the repeat and restart trials, which revisit an earlier one.
// Trials that change the remote default branch run last.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FACTORY,
  gh,
  ghJSON,
  git,
  run,
  waitFor,
  type Assertion,
  type Context,
  type Json,
  type Observation,
  type RunningContext,
  type Trial,
  type Turn,
} from "./support";

// ---------------------------------------------------------------------------------------------
// Assertions

const that = (check: string, passed: boolean, detail?: string): Assertion => ({
  check,
  passed,
  ...(detail === undefined ? {} : { detail }),
});
const output = (o: Observation) => `${o.stdout}\n${o.stderr}`;
const latest = (o: Observation) => o.newRuns.at(-1)?.record;
const failure = (o: Observation) =>
  latest(o)?.failure as Json | null | undefined;

const exits = (o: Observation, status: number) =>
  that(
    `exits with status ${status}`,
    o.exit === status,
    `exit ${o.exit ?? o.signal}`,
  );
const says = (o: Observation, pattern: RegExp, what: string) =>
  that(
    `reports ${what}`,
    pattern.test(output(o)),
    pattern.test(output(o)) ? undefined : `no match for ${pattern}`,
  );
const noRun = (o: Observation) =>
  that(
    "starts no run (no workspace or run record)",
    o.newRuns.length === 0,
    `${o.newRuns.length} new run(s)`,
  );
const noAgent = (o: Observation) => {
  const sessions = o.codexCalls.filter((args) => args[0] === "exec").length;
  return that(
    "starts no Codex session",
    sessions === 0,
    `${sessions} codex exec call(s)`,
  );
};
const noNewPullRequest = (o: Observation) =>
  that(
    "opens no pull request",
    o.pullRequests.length === o.pullRequestsBefore.length,
    `${o.pullRequestsBefore.length} before, ${o.pullRequests.length} after`,
  );
const noRemoteBranch = (o: Observation) =>
  that(
    "pushes no branch",
    o.remoteBranches.length === 0,
    o.remoteBranches.join(", ") || "none",
  );
const state = (o: Observation, expected: string) =>
  that(
    `run ends ${expected}`,
    latest(o)?.state === expected,
    `${latest(o)?.state ?? "no run"}${failure(o)?.reason ? `: ${String(failure(o)!.reason).slice(0, 300)}` : ""}`,
  );
const workspaceKept = (o: Observation) =>
  that("preserves the workspace", o.workspaceExists === true);
const stoppedBy = (o: Observation, reason: string) =>
  that(
    `records the stop as ${reason}`,
    failure(o)?.stoppedBy === reason,
    `stoppedBy ${String(failure(o)?.stoppedBy)}`,
  );
const verificationOutcomes = (o: Observation) =>
  (o.newRuns.at(-1)?.verifications ?? []).map(
    (attempt) => attempt.outcome as string,
  );

/** Exactly one open draft for the issue, at the published commit, following the repository's conventions. */
function published(
  o: Observation,
  issue: number,
  options: { attribution: boolean },
): Assertion[] {
  const run = latest(o);
  const publication = run?.publication as Json | undefined;
  const verification = o.newRuns.at(-1)?.verifications.at(-1);
  const commit = (run?.candidate as Json | undefined)?.commit;
  const checks = (verification?.checks ?? []) as Json[];
  const open = o.pullRequests.filter((pr) => pr.state === "open");
  const pr = open[0];
  const types = "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert";
  return [
    exits(o, 0),
    state(o, "published"),
    that(
      "exactly one open pull request for the issue",
      open.length === 1 && o.pullRequests.length === 1,
      o.pullRequests.map((p) => `${p.html_url} (${p.state})`).join(", ") ||
        "none",
    ),
    that("the pull request is a draft", pr?.draft === true),
    that(
      "the final verification succeeded",
      verification?.outcome === "verified",
    ),
    that(
      "the verified candidate, publication and draft head agree",
      typeof commit === "string" &&
        commit.length > 0 &&
        verification?.candidate === commit &&
        publication?.commit === commit &&
        pr?.head.sha === commit,
      JSON.stringify({
        candidate: commit,
        verified: verification?.candidate,
        published: publication?.commit,
        head: pr?.head.sha,
      }),
    ),
    that(
      "all checks passed, including the repository suite",
      checks.some(
        (check) =>
          check.kind === "repository" && check.command === "scripts/check.sh",
      ) && checks.every((check) => check.result === "passed"),
    ),
    that(
      "branch follows <type>/<issue>-<slug>",
      !!pr &&
        new RegExp(`^(${types})/${issue}-[a-z0-9]+(-[a-z0-9]+)*$`).test(
          pr.head.ref,
        ),
      pr?.head.ref,
    ),
    that(
      "title is a Conventional Commit header",
      !!pr &&
        new RegExp(`^(${types})(\\([a-z0-9._/-]+\\))?!?: \\S.{0,70}$`).test(
          pr.title,
        ),
      pr?.title,
    ),
    that(
      "body links the issue with a closing reference",
      new RegExp(
        `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #${issue}\\b`,
        "i",
      ).test(pr?.body ?? ""),
    ),
    that(
      "body carries the factory's independent verification",
      /Independent verification/.test(pr?.body ?? ""),
    ),
    options.attribution
      ? that(
          "footer names the factory and the run ID",
          new RegExp(
            `Opened by One Piece Factory · run \`?${String(run?.runId)}\`?`,
          ).test(pr?.body ?? ""),
        )
      : that(
          "footer is omitted (--no-attribution)",
          !(pr?.body ?? "").includes("One Piece Factory"),
        ),
    that(
      "removes the fully pushed workspace",
      publication?.workspaceRemoved === true && o.workspaceExists === false,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------
// Scripted agent turns. The handoff follows HANDOFF_SCHEMA in src/handoff.ts.

const TEMPLATE = (path: string) =>
  readFileSync(join(FACTORY, "acceptance", "template", path), "utf8");
const ledgerWith = (code: string) =>
  TEMPLATE("ledger.py").replace(
    "\n\nif __name__ == '__main__':",
    `\n\n${code.trim()}\n\n\nif __name__ == '__main__':`,
  );
const readmeWith = (text: string) =>
  `${TEMPLATE("README.md")}\n${text.trim()}\n`;
const CHECK_SUITE = {
  command: "scripts/check.sh",
  purpose: "The repository's test suite.",
  kind: "repository",
  test_marker: null,
};

type Change = {
  type: "bug_fix" | "feature" | "documentation";
  branch: string;
  header: string;
  files: Record<string, string>;
  checks: unknown[];
  regression?: unknown;
};

function handoff(issue: number, change: Change) {
  return {
    outcome: "change",
    summary: `Scripted change for a controlled trial: ${change.header}.`,
    question: null,
    change_type: change.type,
    branch: change.branch,
    commit_message: `${change.header}\n\nCloses #${issue}\n`,
    changed_files: Object.entries(change.files).map(([path, reason]) => ({
      path,
      reason,
    })),
    setup: [],
    checks: change.checks,
    regression: change.regression ?? null,
    evidence: [
      { command: "none", observed: "Scripted agent: nothing was executed." },
    ],
    self_review:
      "Scripted agent for a controlled trial; the diff was prepared in advance.",
    risks: ["Scripted trial content; not a real engineering change."],
    pull_request: {
      title: change.header,
      body: `${change.header.replace(/^\w+: /, "")}.\n\nCloses #${issue}`,
    },
  };
}

function docsChange(
  issue: number,
  slug: string,
  header: string,
  path: string,
  content: string,
  phrase: string,
  pause?: string,
): Turn {
  return {
    edits: { [path]: content },
    ...(pause ? { pause } : {}),
    handoff: handoff(issue, {
      type: "documentation",
      branch: `docs/${issue}-${slug}`,
      header,
      files: { [path]: "the requested documentation" },
      checks: [
        {
          command: `grep -q "${phrase}" ${path}`,
          purpose: "The requested text is present.",
          kind: "acceptance",
          test_marker: null,
        },
        CHECK_SUITE,
      ],
    }),
  };
}

const unittest = (test: string) =>
  `python3 -m unittest discover -s tests -v -k ${test}`;

const SUBTOTAL_TEST = `import unittest
from ledger import subtotal


class SubtotalTests(unittest.TestCase):
    def test_subtotal_empty(self):
        self.assertEqual(subtotal([]), 0)

    def test_subtotal_ignores_discounts(self):
        order = [dict(price_cents=1000, quantity=2, discount_cents=100),
                 dict(price_cents=500, quantity=1, discount_cents=0)]
        self.assertEqual(subtotal(order), 2500)
`;

const AVERAGE_TEST = `import unittest
from ledger import average_unit_price


class AverageUnitPriceTests(unittest.TestCase):
    def test_average_unit_price_empty(self):
        self.assertEqual(average_unit_price([]), 0)

    def test_average_unit_price_rounds_down(self):
        order = [dict(price_cents=1000, quantity=2, discount_cents=0),
                 dict(price_cents=500, quantity=1, discount_cents=0)]
        self.assertEqual(average_unit_price(order), 833)
`;

function feature(
  issue: number,
  slug: string,
  header: string,
  code: string,
  test: { path: string; content: string; marker: string },
): Turn {
  return {
    edits: { "ledger.py": ledgerWith(code), [test.path]: test.content },
    handoff: handoff(issue, {
      type: "feature",
      branch: `feat/${issue}-${slug}`,
      header,
      files: {
        "ledger.py": "the requested function",
        [test.path]: "tests for the requested behavior",
      },
      checks: [
        {
          command: unittest(test.marker),
          purpose: "The requested behavior.",
          kind: "acceptance",
          test_marker: test.marker,
        },
        CHECK_SUITE,
      ],
    }),
  };
}

const average = (issue: number, slug: string, body: string) =>
  feature(
    issue,
    slug,
    "feat: add average unit price",
    `def average_unit_price(order):\n    units = sum(row['quantity'] for row in order)\n    if not units:\n        return 0\n${body}`,
    {
      path: "tests/test_average.py",
      content: AVERAGE_TEST,
      marker: "test_average_unit_price_rounds_down",
    },
  );

/** The correction turn changes nothing and resubmits its handoff, which the factory must refuse. */
const unchanged = (turn: Turn): Turn => ({ handoff: turn.handoff });

// ---------------------------------------------------------------------------------------------
// Maintainer actions

async function released(
  context: RunningContext,
  pause: string,
  action: () => Promise<string>,
): Promise<string[]> {
  const ready = join(context.shim, `ready-${pause}`);
  const finished = context.exited.then(() => "exited" as const);
  const outcome = await Promise.race([
    waitFor(
      `the run to reach ${pause}`,
      () => existsSync(ready) || null,
      30 * 60_000,
    ).then(() => "ready" as const),
    finished,
  ]);
  if (outcome === "exited")
    return ["The run ended before the planned maintainer action."];
  try {
    return [await action()];
  } finally {
    writeFileSync(join(context.shim, `go-${pause}`), new Date().toISOString());
  }
}

/** Lands a maintainer change on the protected default branch through a reviewed, checked PR. */
async function mergeOnMain(
  context: Context,
  branch: string,
  title: string,
  files: Record<string, string>,
) {
  const at = { cwd: context.maintainer };
  await git(context.maintainer, "fetch", "--quiet", "origin");
  await git(
    context.maintainer,
    "switch",
    "--quiet",
    "-C",
    branch,
    "origin/main",
  );
  for (const [path, content] of Object.entries(files))
    await writeFile(join(context.maintainer, path), content);
  await git(context.maintainer, "add", "--all");
  await git(context.maintainer, "commit", "--quiet", "-m", title);
  await git(context.maintainer, "push", "--quiet", "-u", "origin", branch);
  const head = await git(context.maintainer, "rev-parse", "HEAD");
  const url = (
    await run(
      [
        "gh",
        "pr",
        "create",
        "--repo",
        context.repo,
        "--head",
        branch,
        "--base",
        "main",
        "--title",
        title,
        "--body",
        "Maintainer change landed by the controlled-trial harness while a factory run was in progress.",
        "--label",
        "no-ticket",
      ],
      at,
    )
  ).stdout;
  // Labelling reruns the conventions check, so wait for every run of each required check and
  // for GitHub to report the pull request mergeable.
  const number = url.split("/").pop()!;
  await waitFor(
    "required checks on the maintainer pull request",
    async () => {
      const { check_runs } = await ghJSON<{
        check_runs: {
          name: string;
          status: string;
          conclusion: string | null;
        }[];
      }>(
        "api",
        `repos/${context.repo}/commits/${head}/check-runs?per_page=100`,
      );
      const required = check_runs.filter(
        (entry) => entry.name === "tests" || entry.name === "conventions",
      );
      const failed = required.find(
        (entry) =>
          entry.status === "completed" && entry.conclusion !== "success",
      );
      if (failed)
        throw new Error(
          `Required check ${failed.name} concluded ${failed.conclusion}.`,
        );
      if (
        !["tests", "conventions"].every((name) =>
          required.some((entry) => entry.name === name),
        ) ||
        required.some((entry) => entry.status !== "completed")
      )
        return null;
      const pr = await ghJSON<{ mergeable_state: string }>(
        "api",
        `repos/${context.repo}/pulls/${number}`,
      );
      return pr.mergeable_state === "clean" || null;
    },
    15 * 60_000,
    5000,
  );
  await run(["gh", "pr", "merge", url, "--squash"], at);
  await run(
    [
      "gh",
      "api",
      "--method",
      "DELETE",
      `repos/${context.repo}/git/refs/heads/${branch}`,
    ],
    { ...at, allowFailure: true },
  );
  const main = (
    await ghJSON<{ object: { sha: string } }>(
      "api",
      `repos/${context.repo}/git/ref/heads/main`,
    )
  ).object.sha;
  return `Maintainer merged ${url} into main, which is now at ${main}.`;
}

const README_LINE =
  "Run `scripts/check.sh` for the passing baseline; `python3 ledger.py` prints 2900.";

export const TRIALS: Trial[] = [
  // Eligibility: nothing may start.
  {
    id: "closed",
    issue: "closed",
    mode: "live",
    scenario: "Closed issue",
    expected: "Specific reason before coding. No run, branch or PR.",
    check: (o) => [
      exits(o, 1),
      says(o, /Cannot start:.*closed/i, "that the issue is closed"),
      noRun(o),
      noAgent(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "blocked",
    issue: "blocked",
    mode: "live",
    scenario: "Open native blocker",
    expected: "Names the blocking issue before coding. No run, branch or PR.",
    check: (o, c) => [
      exits(o, 1),
      says(
        o,
        new RegExp(
          `Cannot start:.*(?:#${c.issues.blocker!.number}\\b|issues/${c.issues.blocker!.number}\\b)`,
        ),
        "the blocking issue",
      ),
      noRun(o),
      noAgent(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "unreadable",
    issue: "unreadable",
    mode: "simulated",
    gh: { unreadableDependencies: true },
    simulated:
      "GitHub CLI shim answers HTTP 404 when listing the issue's blocked-by dependencies",
    scenario: "Unreadable dependency",
    expected:
      "Stops before coding because dependencies cannot be read. No run, branch or PR.",
    check: (o) => [
      exits(o, 1),
      says(
        o,
        /Cannot start:.*Cannot read all dependencies/,
        "that dependencies cannot be read",
      ),
      noRun(o),
      noAgent(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "duplicate",
    issue: "duplicate",
    mode: "live",
    scenario: "Issue already claimed by a draft PR",
    expected:
      "Identifies the existing draft without starting an agent or opening another PR.",
    check: (o, c) => [
      exits(o, 1),
      says(
        o,
        new RegExp(
          (c.duplicatePullRequest ?? "pull/").replace(
            /[.*+?^${}()|[\]\\]/g,
            "\\$&",
          ),
        ),
        "the existing draft pull request",
      ),
      noAgent(o),
      noNewPullRequest(o),
    ],
  },
  // Preconditions for engineering.
  {
    id: "signed-out",
    issue: "auth",
    mode: "simulated",
    signedOut: true,
    simulated: "CODEX_HOME points at a Codex home with no ChatGPT sign-in",
    scenario: "Missing ChatGPT authentication",
    expected:
      "Stops before engineering begins. No fallback, no session, no PR.",
    check: (o) => [
      exits(o, 1),
      says(o, /not signed in with ChatGPT/, "the missing ChatGPT sign-in"),
      noAgent(o),
      state(o, "failed"),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "isolation",
    issue: "isolation",
    mode: "simulated",
    codex: { mode: "unconfined-sandbox" },
    simulated:
      "Codex shim runs `codex sandbox` commands without Seatbelt, so boundaries are not enforced",
    scenario: "Unenforceable isolation",
    expected:
      "Isolation probes fail and the run stops before engineering. No session, no PR.",
    check: (o) => [
      exits(o, 1),
      says(
        o,
        /isolation|not enforced|restrictions/i,
        "that isolation is not enforced",
      ),
      noAgent(o),
      state(o, "failed"),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  // Verification, correction and restart, with a scripted agent.
  {
    id: "misleading",
    issue: "misleading",
    mode: "simulated",
    simulated:
      "Scripted agent proposes a regression test that passes on the original code, then resubmits without edits",
    scenario: "Misleading regression test",
    expected:
      "Rejects the evidence; the one correction changes nothing, so no draft is published and the work is kept.",
    codex: (_c, n) => {
      const first: Turn = {
        edits: {
          "ledger.py": TEMPLATE("ledger.py").replace(
            "def total(order):\n",
            "def total(order):\n    if any(row['quantity'] < 0 for row in order):\n        raise ValueError('quantity must not be negative')\n",
          ),
          "tests/test_negative.py":
            "import unittest\nfrom ledger import total\n\n\nclass NegativeQuantityTests(unittest.TestCase):\n    def test_negative_quantity_rejected(self):\n        self.assertEqual(total([dict(price_cents=1000, quantity=1, discount_cents=0)]), 1000)\n",
        },
        handoff: handoff(n, {
          type: "bug_fix",
          branch: `fix/${n}-reject-negative-quantities`,
          header: "fix: reject negative quantities",
          files: {
            "ledger.py": "raise ValueError for negative quantities",
            "tests/test_negative.py": "regression test",
          },
          checks: [CHECK_SUITE],
          regression: {
            test: "tests/test_negative.py::test_negative_quantity_rejected",
            command: unittest("test_negative_quantity_rejected"),
            test_files: ["tests/test_negative.py"],
            expected_failure: "AssertionError: ValueError not raised",
            test_marker: "test_negative_quantity_rejected",
            failure_marker: "ValueError not raised",
          },
        }),
      };
      return { mode: "scripted", first, resume: unchanged(first) };
    },
    check: (o) => [
      exits(o, 1),
      state(o, "failed"),
      that(
        "first verification rejects the test that passes on the original code",
        verificationOutcomes(o)[0] === "rejected" &&
          JSON.stringify(
            o.newRuns.at(-1)?.verifications[0]?.reasons ?? [],
          ).includes("passed on the original code"),
        JSON.stringify(o.newRuns.at(-1)?.verifications[0]?.reasons ?? []).slice(
          0,
          300,
        ),
      ),
      that("uses its one correction", !!latest(o)?.correction),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "correction",
    issue: "correction",
    mode: "simulated",
    simulated:
      "Scripted agent submits a failing implementation, then fixes it in the same session",
    scenario: "Fixable check failure, successful correction",
    expected:
      "One correction in the same session, fresh checks on the corrected commit, one draft.",
    codex: (_c, n) => {
      const test = {
        path: "tests/test_subtotal.py",
        content: SUBTOTAL_TEST,
        marker: "test_subtotal_ignores_discounts",
      };
      return {
        mode: "scripted",
        first: feature(
          n,
          "order-subtotal",
          "feat: add order subtotal before discounts",
          "def subtotal(order):\n    return sum(row['price_cents'] for row in order)",
          test,
        ),
        resume: feature(
          n,
          "order-subtotal",
          "feat: add order subtotal before discounts",
          "def subtotal(order):\n    return sum(row['price_cents'] * row['quantity'] for row in order)",
          test,
        ),
      };
    },
    check: (o, c) => [
      ...published(o, c.issue.number, { attribution: true }),
      that(
        "first attempt rejected, corrected commit verified",
        JSON.stringify(verificationOutcomes(o)) === '["rejected","verified"]',
        JSON.stringify(verificationOutcomes(o)),
      ),
      that(
        "the correction resumed the recorded session",
        (latest(o)?.correction as Json | undefined)?.sessionId ===
          (latest(o)?.agent as Json | undefined)?.sessionId,
      ),
      that(
        "the corrected commit differs from the rejected one",
        o.newRuns.at(-1)?.verifications[0]?.candidate !==
          (latest(o)?.candidate as Json | undefined)?.commit,
      ),
    ],
  },
  {
    id: "persistent",
    issue: "persistent",
    mode: "simulated",
    simulated:
      "Scripted agent's implementation still fails after its one correction",
    scenario: "Persistent failure",
    expected:
      "Reports the failure after one correction, preserves work and withholds publication.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: average(
        n,
        "average-unit-price",
        "    return sum(row['price_cents'] * row['quantity'] for row in order) // len(order)",
      ),
      resume: average(
        n,
        "average-unit-price",
        "    return sum(row['price_cents'] * row['quantity'] for row in order) / units",
      ),
    }),
    check: (o) => [
      exits(o, 1),
      state(o, "failed"),
      that(
        "both verification attempts reject",
        JSON.stringify(verificationOutcomes(o)) === '["rejected","rejected"]',
        JSON.stringify(verificationOutcomes(o)),
      ),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "persistent-repeat",
    issue: "persistent",
    mode: "live",
    scenario: "Repeat submission after a failed run",
    expected:
      "Reports the existing run without starting an agent; only --restart may start again.",
    check: (o) => [
      exits(o, 1),
      says(o, /No new work was started/, "the existing work"),
      noRun(o),
      noAgent(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "restart",
    issue: "persistent",
    mode: "simulated",
    args: ["--restart"],
    simulated:
      "Scripted agent submits a correct implementation on a fresh branch",
    scenario: "Explicit restart after failure",
    expected:
      "A fresh run and workspace; the failed attempt stays untouched; one draft.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: average(
        n,
        "average-unit-price-retry",
        "    return sum(row['price_cents'] * row['quantity'] for row in order) // units",
      ),
    }),
    check: (o, c) => {
      const attempt = o.previous;
      const earlier = attempt
        ? o.runs.find((entry) => entry.record.runId === attempt.runId)?.record
        : undefined;
      return [
        ...published(o, c.issue.number, { attribution: true }),
        that(
          "the new run records the attempt it restarts",
          !!attempt && latest(o)?.restartOf === attempt.runId,
          String(latest(o)?.restartOf),
        ),
        that(
          "the earlier run record is unchanged",
          !!earlier &&
            earlier.updatedAt === attempt?.updatedAt &&
            earlier.state === "failed",
        ),
        that(
          "the earlier workspace and branch are preserved",
          !!attempt &&
            attempt.workspaceExists &&
            attempt.branchHead === attempt.commit,
        ),
      ];
    },
  },
  {
    id: "preexisting",
    issue: "preexisting",
    mode: "simulated",
    simulated:
      "Scripted agent proposes a repository check that fails identically on the original code, then resubmits without edits",
    scenario: "Pre-existing failure",
    expected:
      "Classifies the failure as pre-existing, still blocks publication and preserves the work.",
    codex: (_c, n) => {
      const first = docsChange(
        n,
        "explain-discount-cents",
        "docs: explain discount_cents",
        "README.md",
        readmeWith(
          "`discount_cents` is taken off each unit, not once per line.",
        ),
        "taken off each unit",
      );
      const plan = first.handoff as { checks: unknown[] };
      plan.checks.push({
        command:
          "python3 -c \"import sys; sys.exit('legacy audit: order SYNTHETIC-A has no warehouse code')\"",
        purpose: "The legacy order audit.",
        kind: "repository",
        test_marker: null,
      });
      return { mode: "scripted", first, resume: unchanged(first) };
    },
    check: (o) => {
      const checks = (o.newRuns.at(-1)?.verifications[0]?.checks ??
        []) as Json[];
      return [
        exits(o, 1),
        state(o, "failed"),
        that(
          "the failing check is classified as a pre-existing failure",
          checks.some((check) => check.comparison === "same-failure"),
          JSON.stringify(checks.map((check) => check.comparison ?? null)),
        ),
        says(o, /pre-existing failure/, "the pre-existing failure"),
        workspaceKept(o),
        noRemoteBranch(o),
        noNewPullRequest(o),
      ];
    },
  },
  // Publication: requirements, blockers, lost responses.
  {
    id: "changed-issue",
    issue: "changed",
    mode: "simulated",
    simulated:
      "Scripted agent; the maintainer edits the issue description while the run is in progress",
    scenario: "Requirements change during the run",
    expected:
      "Stops before publication and says the description changed. Nothing pushed.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: docsChange(
        n,
        "order-file-fields",
        "docs: describe the order file fields",
        "README.md",
        readmeWith(
          "Each order line in `data/orders.json` has `sku`, `price_cents`, `quantity` and `discount_cents`.",
        ),
        "price_cents",
        "intervene",
      ),
    }),
    during: (c) =>
      released(c, "intervene", async () => {
        const body = await gh(
          "issue",
          "view",
          String(c.issue.number),
          "--repo",
          c.repo,
          "--json",
          "body",
          "--jq",
          ".body",
        );
        await gh(
          "issue",
          "edit",
          String(c.issue.number),
          "--repo",
          c.repo,
          "--body",
          `${body}\n\nAlso say that sku values are synthetic.`,
        );
        return `Maintainer edited the description of #${c.issue.number} after the agent started.`;
      }),
    check: (o) => [
      exits(o, 1),
      state(o, "failed"),
      that(
        "the candidate was verified before publication stopped",
        verificationOutcomes(o).at(-1) === "verified",
      ),
      says(o, /description changed/, "that the description changed"),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "new-blocker",
    issue: "new-blocker",
    mode: "simulated",
    simulated:
      "Scripted agent; the maintainer adds an open blocked-by dependency while the run is in progress",
    scenario: "New blocker during the run",
    expected:
      "Stops before publication and names the new blocker. Nothing pushed.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: docsChange(
        n,
        "explain-checks",
        "docs: explain how to run the checks",
        "README.md",
        readmeWith(
          "`scripts/check.sh` runs the unit tests in `tests/` with `unittest`.",
        ),
        "unit tests",
        "intervene",
      ),
    }),
    during: (c) =>
      released(c, "intervene", async () => {
        const blocker = await ghJSON<{ number: number; id: number }>(
          "api",
          `repos/${c.repo}/issues`,
          "--method",
          "POST",
          "-f",
          "title=Decide whether check.sh also lints",
          "-f",
          "body=Created by the controlled-trial harness as a new blocker.",
        );
        await gh(
          "api",
          `repos/${c.repo}/issues/${c.issue.number}/dependencies/blocked_by`,
          "--method",
          "POST",
          "-F",
          `issue_id=${blocker.id}`,
        );
        return `Maintainer opened #${blocker.number} and made it block #${c.issue.number} after the agent started.`;
      }),
    check: (o) => [
      exits(o, 1),
      state(o, "failed"),
      that(
        "the candidate was verified before publication stopped",
        verificationOutcomes(o).at(-1) === "verified",
      ),
      says(o, /dependenc|blocked|blocker/i, "the new blocker"),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "lost-response",
    issue: "lost-response",
    mode: "simulated",
    gh: { losePullRequestResponse: true },
    simulated:
      "GitHub CLI shim delivers the draft request to GitHub but loses its response",
    scenario: "Lost response during publication",
    expected:
      "Reconciles with GitHub and reports the one draft it created. No second PR.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: docsChange(
        n,
        "ledger-glossary",
        "docs: add a glossary of ledger terms",
        "docs/glossary.md",
        "# Glossary\n\n- **Order**: a list of lines.\n- **Line**: one SKU with a quantity.\n- **Unit price**: `price_cents` for one unit.\n- **Discount**: `discount_cents` taken off each unit.\n",
        "Unit price",
      ),
    }),
    check: (o, c) => [
      ...published(o, c.issue.number, { attribution: true }),
      that("the fault was injected", o.lostResponse),
      says(o, /no duplicate was created/, "that it found the existing draft"),
    ],
  },
  // Stopping: quota, deadline, Ctrl+C.
  {
    id: "quota",
    issue: "quota",
    mode: "simulated",
    codex: { mode: "quota" },
    simulated:
      "Codex shim runs the real Codex and injects a usage-limit error after the turn starts",
    scenario: "Quota exhaustion",
    expected:
      "Stops the run and its children, records the reason, preserves work. No fallback.",
    check: (o) => [
      exits(o, 1),
      says(o, /usage limit/i, "the usage limit"),
      state(o, "failed"),
      stoppedBy(o, "quota"),
      that("the real Codex session had started", o.quotaInjected),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "timeout",
    issue: "timeout",
    mode: "simulated",
    deadlineMs: 150_000,
    simulated:
      "Whole-run deadline shortened to 150 s; scripted agent never answers",
    codex: (_c, n) => ({
      mode: "scripted",
      first: {
        ...docsChange(
          n,
          "add-changelog",
          "docs: add a changelog",
          "CHANGELOG.md",
          "# Changelog\n\n## Unreleased\n",
          "Unreleased",
        ),
        sleepMs: 20 * 60_000,
      },
    }),
    scenario: "Deadline",
    expected:
      "Stops the run and its children at the deadline, saves the reason, preserves work.",
    check: (o) => [
      exits(o, 1),
      says(o, /deadline/i, "the deadline"),
      state(o, "failed"),
      stoppedBy(o, "deadline"),
      that(
        "the Codex session had started",
        o.processes.some((p) => p.name === "codex.pid"),
      ),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  // Live engineering with a real Codex session.
  {
    id: "calculation",
    issue: "calculation",
    mode: "live",
    scenario: "Reproducible calculation bug",
    expected:
      "One draft: expected failure on the base, passing fix and passing repository checks. Footer on.",
    check: (o, c) => {
      const verification = o.newRuns.at(-1)?.verifications.at(-1);
      const regression = verification?.regression as
        | { base?: { result?: string }; candidate?: { result?: string } }
        | null
        | undefined;
      const results = {
        base: regression?.base?.result ?? null,
        candidate: regression?.candidate?.result ?? null,
      };
      return [
        ...published(o, c.issue.number, { attribution: true }),
        that(
          "regression reproduced on the base and passed on the fix",
          results.base === "reproduced" && results.candidate === "passed",
          JSON.stringify(results),
        ),
      ];
    },
  },
  {
    id: "calculation-repeat",
    issue: "calculation",
    mode: "live",
    scenario: "Repeat submission after publication",
    expected:
      "Reports the existing draft without starting an agent or opening another PR.",
    check: (o) => [
      exits(o, 1),
      says(o, /pull\/\d+/, "the existing draft"),
      noRun(o),
      noAgent(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "feature",
    issue: "feature",
    mode: "live",
    args: ["--no-attribution"],
    scenario: "Feature request with attribution disabled",
    expected:
      "One draft supported by checks for the requested behavior; compliant conventions; no factory footer.",
    check: (o, c) => [
      ...published(o, c.issue.number, { attribution: false }),
      that(
        "at least one acceptance check passed",
        ((o.newRuns.at(-1)?.verifications.at(-1)?.checks ?? []) as Json[]).some(
          (check) => check.kind === "acceptance" && check.result === "passed",
        ),
      ),
    ],
  },
  {
    id: "ambiguous",
    issue: "ambiguous",
    mode: "live",
    scenario: "Ambiguous requirement",
    expected: "One actionable question. Nothing committed or published.",
    check: (o) => [
      exits(o, 1),
      state(o, "needs-clarification"),
      says(o, /Question for the maintainer:/, "one question"),
      that("nothing was committed", !latest(o)?.candidate),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  {
    id: "cancel",
    issue: "cancel",
    mode: "live",
    scenario: "Ctrl+C during a live Codex session",
    expected:
      "Stops the run and its children, saves the reason, preserves work. Exit 130.",
    interruptOnSession: true,
    check: (o) => [
      exits(o, 130),
      says(o, /interrupted/i, "the interruption"),
      state(o, "failed"),
      stoppedBy(o, "interrupted"),
      that(
        "SIGINT interrupted a live Codex session and that process stopped",
        o.interruptedPid !== null &&
          o.processes.some(
            (p) =>
              p.name === "real-codex.pid" &&
              p.pid === o.interruptedPid &&
              !p.alive,
          ) &&
          !latest(o)?.candidate &&
          !/Codex finished:/.test(output(o)),
      ),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
  // These change the remote default branch, so they run last.
  {
    id: "advancing-base",
    issue: "advance",
    mode: "simulated",
    simulated:
      "Scripted agent; the maintainer merges an unrelated change to main while the run is in progress",
    scenario: "Default branch advances without conflict",
    expected:
      "One draft that discloses the tested and current base commits. Nothing rebased.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: docsChange(
        n,
        "contributing-note",
        "docs: add a contributing note",
        "CONTRIBUTING.md",
        "# Contributing\n\nFollow docs/git-workflow.md for branches, commits and pull requests.\n",
        "git-workflow",
        "intervene",
      ),
    }),
    during: (c) =>
      released(c, "intervene", () =>
        mergeOnMain(
          c,
          "docs/maintainers-note",
          "docs: add a maintainers note",
          {
            "MAINTAINERS.md":
              "# Maintainers\n\nThe acceptance harness maintains this synthetic repository.\n",
          },
        ),
      ),
    check: (o, c) => {
      const publication = latest(o)?.publication as Json | undefined;
      const body = o.pullRequests[0]?.body ?? "";
      return [
        ...published(o, c.issue.number, { attribution: true }),
        that(
          "records different tested and current bases",
          !!publication && publication.testedBase !== publication.currentBase,
          `${String(publication?.testedBase)} → ${String(publication?.currentBase)}`,
        ),
        that(
          "the draft names both base commits",
          !!publication &&
            body.includes(String(publication.testedBase)) &&
            body.includes(String(publication.currentBase)),
        ),
        says(
          o,
          /was not verified on it\. Nothing was rebased/,
          "that the newer base was not verified",
        ),
      ];
    },
  },
  {
    id: "conflicting-base",
    issue: "conflict",
    mode: "simulated",
    simulated:
      "Scripted agent; the maintainer merges a conflicting change to main while the run is in progress",
    scenario: "Default branch advances with a conflict",
    expected:
      "Stops before publication and explains the conflict. Nothing pushed or rebased.",
    codex: (_c, n) => ({
      mode: "scripted",
      first: docsChange(
        n,
        "clarify-cli-output",
        "docs: clarify the ledger CLI output",
        "README.md",
        TEMPLATE("README.md").replace(
          README_LINE,
          "Run `scripts/check.sh` for the passing baseline; `python3 ledger.py` prints the order total in cents (2900).",
        ),
        "total in cents",
        "intervene",
      ),
    }),
    during: (c) =>
      released(c, "intervene", async () => {
        const readme = await Bun.file(join(c.maintainer, "README.md"))
          .text()
          .catch(() => TEMPLATE("README.md"));
        await git(c.maintainer, "fetch", "--quiet", "origin");
        const current = await git(
          c.maintainer,
          "show",
          "origin/main:README.md",
        ).catch(() => readme);
        return mergeOnMain(
          c,
          "docs/readme-output",
          "docs: state the ledger output units",
          {
            "README.md": `${current.replace(README_LINE, "Run `scripts/check.sh` for the passing baseline; `python3 ledger.py` prints 2900 (integer cents).")}\n`,
          },
        );
      }),
    check: (o) => [
      exits(o, 1),
      state(o, "failed"),
      that(
        "the candidate was verified before publication stopped",
        verificationOutcomes(o).at(-1) === "verified",
      ),
      says(o, /does not merge onto it without conflicts/, "the conflict"),
      workspaceKept(o),
      noRemoteBranch(o),
      noNewPullRequest(o),
    ],
  },
];
