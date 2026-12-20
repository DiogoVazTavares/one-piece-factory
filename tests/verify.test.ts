import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IsolationError, preparePolicy } from "../src/execution-policy";
import { confirmIsolation } from "../src/isolation-probes";
import {
  commitHandoff,
  commitRevision,
  parseHandoff,
  type ChangeHandoff,
} from "../src/handoff";
import { createProgress } from "../src/progress";
import { loadRun } from "../src/run-store";
import {
  currentVerification,
  verificationFeedback,
  verifiedCommit,
  verifyCandidate,
  type Verification,
} from "../src/verify";
import {
  checkoutState,
  git,
  installFakeCodex,
  preparedRun,
  sandboxAvailable,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-verify-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 120_000;

// The CSV pilot in miniature: a leading blank line makes the importer reject the header.
const IMPORTER = `line=0; header=""
while IFS= read -r row || [ -n "$row" ]; do
  line=$((line + 1))
  if [ -z "$header" ]; then
    header=$row
    [ "$header" = "date,amount" ] || { echo "Unsupported CSV columns." >&2; exit 1; }
    continue
  fi
  echo "transaction $row on line $line"
done < "$1"
`;
const FIXED = IMPORTER.replace(
  `  if [ -z "$header" ]; then\n`,
  `  if [ -z "$header" ] && [ -z "$row" ]; then continue; fi\n  if [ -z "$header" ]; then\n`,
);
const importTest = (
  name: string,
  file: string,
  line: number,
) => `echo "test: ${name}"
out=$(sh importer.sh tests/fixtures/${file} 2>&1)
[ "$out" = "transaction 2026-01-01,5 on line ${line}" ] || { echo "unexpected: $out"; exit 1; }
echo "ok: ${name}"
`;
const FILES = {
  "importer.sh": IMPORTER,
  "check.sh":
    'for t in tests/*.sh; do sh "$t" || exit 1; done\necho "all tests passed"\n',
  "tests/ordinary.sh": importTest("ordinary file", "ordinary.csv", 2),
  "tests/fixtures/ordinary.csv": "date,amount\n2026-01-01,5\n",
};
/** The fix and its regression test, in separate files. */
const EDITS: Record<string, string | null> = {
  "importer.sh": FIXED,
  "tests/blank-line.sh": importTest("leading blank line", "blank-line.csv", 3),
  "tests/fixtures/blank-line.csv": "\ndate,amount\n2026-01-01,5\n",
};

const BUG_FIX = {
  outcome: "change",
  summary: "Skip blank lines before the header.",
  question: null,
  change_type: "bug_fix",
  branch: "fix/42-blank-line",
  commit_message:
    "fix: accept a blank line before the CSV header\n\nCloses #42\n",
  changed_files: Object.keys(EDITS).map((path) => ({
    path,
    reason: "part of the fix",
  })),
  setup: [],
  checks: [
    {
      command: "sh check.sh",
      purpose: "every test",
      kind: "repository",
      test_marker: null,
    },
  ],
  regression: {
    test: "tests/blank-line.sh",
    command: "sh tests/blank-line.sh",
    test_files: ["tests/blank-line.sh", "tests/fixtures/blank-line.csv"],
    expected_failure:
      "The importer rejects the header with Unsupported CSV columns.",
    test_marker: "test: leading blank line",
    failure_marker: "Unsupported CSV columns.",
  },
  evidence: [{ command: "sh check.sh", observed: "all tests passed" }],
  self_review: "Only blank lines before the header are skipped.",
  risks: ["CRLF input is not covered."],
  pull_request: {
    title: "fix: accept a blank line before the CSV header",
    body: "Closes #42",
  },
};

type Overrides = {
  files?: Record<string, string>;
  edits?: Record<string, string | null>;
  handoff?: Record<string, unknown>;
  hook?: string;
};

/** A run whose candidate the factory committed from the agent's edits, ready for verification. */
async function candidate(overrides: Overrides = {}) {
  const f = await preparedRun(temporary, { files: overrides.files ?? FILES });
  if (overrides.hook) {
    // An installed default hook, which the factory copies into the Git view for each commit.
    await writeFile(
      join(f.checkout, ".git", "hooks", "commit-msg"),
      overrides.hook,
      { mode: 0o755 },
    );
  }
  // Real Seatbelt enforcement on macOS with Codex installed; elsewhere a stand-in runs commands directly.
  const fake = sandboxAvailable ? null : await installFakeCodex(f.root, {});
  const policyOptions = fake
    ? { codex: fake.codex, codexHome: fake.codexHome }
    : {};
  const policy = await preparePolicy(f.run, { home: f.home, ...policyOptions });
  const edits = overrides.edits ?? EDITS;
  await applyEdits(f.run.workspace.path, edits);
  const handoff = parseHandoff({
    ...BUG_FIX,
    changed_files: Object.keys(edits).map((path) => ({
      path,
      reason: "part of the change",
    })),
    ...overrides.handoff,
  }) as ChangeHandoff;
  const run = await commitHandoff(f.run.runId, handoff, policy, {
    home: f.home,
  });
  const output: string[] = [];
  const progress = createProgress({
    mode: "plain",
    write: (text) => output.push(text),
    clock: () => 0,
  });
  const verify = (
    h: ChangeHandoff = handoff,
    options: Parameters<typeof verifyCandidate>[2] = {},
  ) =>
    verifyCandidate(f.run.runId, h, {
      home: f.home,
      policy: policyOptions,
      progress,
      ...options,
    });
  return { ...f, policy, policyOptions, handoff, run, output, verify };
}

async function applyEdits(
  workspace: string,
  edits: Record<string, string | null>,
) {
  for (const [path, content] of Object.entries(edits)) {
    const target = join(workspace, path);
    if (content === null) await rm(target);
    else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  }
}

const recorded = async (home: string, runId: string, attempt: number) =>
  JSON.parse(
    await readFile(
      join(home, "runs", runId, "verification", `${attempt}.json`),
      "utf8",
    ),
  ) as Verification;

test(
  "stops a clean Bun copy before verification setup when Bun is missing",
  async () => {
    const f = await candidate({
      files: { ...FILES, "bun.lock": "{}" },
      handoff: {
        setup: [{ command: "echo preparing", purpose: "prepare dependencies" }],
      },
    });
    const fake = await installFakeCodex(
      await mkdtemp(join(temporary, "verify-bun-")),
      {},
    );
    const failure = await f
      .verify(f.handoff, {
        policy: {
          codex: fake.codex,
          codexHome: fake.codexHome,
          path: "/usr/bin:/bin",
        },
      })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("Bun is not on the sandbox's PATH");
    expect((await fake.calls()).flatMap((call) => call.args)).not.toContain(
      "echo preparing",
    );
  },
  SLOW,
);

test(
  "a valid regression fails as expected on the original code with only the test changes and passes on the candidate",
  async () => {
    // Setup may add untracked output, such as installed dependencies.
    const f = await candidate({
      handoff: {
        setup: [
          {
            command: "mkdir -p node_modules && echo dep > node_modules/dep.txt",
            purpose: "dependencies",
          },
        ],
      },
    });
    // Uncommitted edits left in the agent's workspace must not reach verification.
    await writeFile(join(f.run.workspace.path, "importer.sh"), IMPORTER);
    await writeFile(
      join(f.run.workspace.path, "tests", "stray.sh"),
      "exit 1\n",
    );

    const verification = await f.verify();
    expect(verification.reasons).toEqual([]);
    expect(verification).toMatchObject({
      outcome: "verified",
      base: f.run.base.commit,
      candidate: f.run.candidate!.commit,
      branch: "fix/42-blank-line",
    });
    expect(verification.files).toEqual([
      "importer.sh",
      "tests/blank-line.sh",
      "tests/fixtures/blank-line.csv",
    ]);

    const { regression } = verification;
    expect(regression?.base).toMatchObject({
      result: "reproduced",
      signs: { testMarker: true, failureMarker: true, skipped: false },
    });
    expect(regression?.base.execution).toMatchObject({
      copy: "base-with-tests",
      step: "regression",
      command: "sh tests/blank-line.sh",
      status: 1,
      timedOut: false,
    });
    expect(regression?.base.execution?.output).toContain(
      "unexpected: Unsupported CSV columns.",
    );
    expect(regression?.candidate).toMatchObject({
      result: "passed",
      signs: { testMarker: true, failureMarker: false },
    });
    expect(regression?.candidate.execution?.output).toContain(
      "ok: leading blank line",
    );
    expect(verification.checks).toMatchObject([
      {
        command: "sh check.sh",
        kind: "repository",
        result: "passed",
        comparison: null,
        execution: { status: 0 },
      },
    ]);

    // Each copy is identified by what it held: the base tree plus the test files, then the candidate's tree.
    const [withTests, candidateCopy] = verification.copies;
    expect(withTests).toMatchObject({
      label: "base-with-tests",
      commit: f.run.base.commit,
      testFiles: ["tests/blank-line.sh", "tests/fixtures/blank-line.csv"],
      setupPassed: true,
    });
    expect(withTests!.tree).not.toBe(
      await git(
        f.run.workspace.path,
        "rev-parse",
        `${f.run.base.commit}^{tree}`,
      ),
    );
    expect(candidateCopy).toMatchObject({
      label: "candidate",
      commit: f.run.candidate!.commit,
      tree: await git(f.run.workspace.path, "rev-parse", "HEAD^{tree}"),
      modified: null,
    });
    // Building the copy wrote no objects into the shared store.
    expect(
      git(f.checkout, "cat-file", "-t", withTests!.tree),
    ).rejects.toThrow();
    expect(verification.copies).toHaveLength(2);
    // The agent's account is recorded apart from the observations.
    expect(verification.agent).toEqual({
      summary: BUG_FIX.summary,
      expectedFailure: BUG_FIX.regression.expected_failure,
      evidence: BUG_FIX.evidence,
      selfReview: BUG_FIX.self_review,
      risks: BUG_FIX.risks,
    });

    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.verification).toEqual({
      attempt: 1,
      candidate: f.run.candidate!.commit,
      outcome: "verified",
      file: join(f.home, "runs", run.runId, "verification", "1.json"),
    });
    expect(await recorded(f.home, run.runId, 1)).toEqual(verification);
    expect(await verifiedCommit(run.runId, { home: f.home })).toBe(
      f.run.candidate!.commit,
    );
    expect(verification.schema).toBe(1);
    // Records with an unknown schema cannot qualify a commit for publication.
    await writeFile(
      run.verification!.file,
      JSON.stringify({ ...verification, schema: 999 }),
    );
    expect(verifiedCommit(run.runId, { home: f.home })).rejects.toThrow(
      "no verified candidate",
    );
    // Copies are temporary; the record keeps the observations.
    expect(
      existsSync(
        join(f.home, "runs", run.runId, "verification", "1-candidate"),
      ),
    ).toBe(false);
    expect(JSON.stringify(verification)).not.toContain(f.home);
    expect(await checkoutState(f.checkout, ["fix/42-blank-line"])).toEqual(
      f.before,
    );
    expect(f.output.join("")).toContain(
      "[00:00] Original code with the test changes: the regression test failed as expected\n",
    );
  },
  SLOW,
);

test(
  "a test that passes on both versions proves nothing and rejects the candidate",
  async () => {
    // The new test imports an ordinary file, which the original importer already handles.
    const edits = {
      ...EDITS,
      "tests/blank-line.sh": importTest(
        "leading blank line",
        "ordinary.csv",
        2,
      ),
    };
    const f = await candidate({ edits });
    const verification = await f.verify();
    expect(verification.outcome).toBe("rejected");
    expect(verification.regression?.base.result).toBe("passed");
    expect(verification.regression?.candidate.result).toBe("passed");
    expect(verification.reasons).toEqual([
      "The regression test tests/blank-line.sh passed on the original code, so it does not demonstrate the defect.",
    ]);
    expect(verifiedCommit(f.run.runId, { home: f.home })).rejects.toThrow(
      "no verified candidate commit",
    );
  },
  SLOW,
);

test(
  "a failure caused by a missing dependency is not the expected failure",
  async () => {
    // The test relies on a helper that only the candidate adds, outside the test-only files.
    const edits = {
      ...EDITS,
      "tests/helpers.sh":
        'expect_line() { [ "$1" = "$2" ] || { echo "unexpected: $1"; exit 1; }; }\n',
      "tests/blank-line.sh": `echo "test: leading blank line"\n. ./tests/helpers.sh\nexpect_line "$(sh importer.sh tests/fixtures/blank-line.csv 2>&1)" "transaction 2026-01-01,5 on line 3"\n`,
    };
    const f = await candidate({ edits });
    const verification = await f.verify();
    expect(verification.outcome).toBe("rejected");
    expect(verification.regression?.base).toMatchObject({
      result: "other-failure",
      signs: { testMarker: true, failureMarker: false },
    });
    expect(verification.regression?.candidate.result).toBe("passed");
    expect(verification.reasons[0]).toContain(
      "failed on the original code without the expected failure text, for example because of a missing dependency",
    );

    // A setup command that cannot install what the checks need stops every copy before its tests.
    const broken = await candidate({
      handoff: {
        setup: [{ command: "test -d vendor", purpose: "dependencies" }],
      },
    });
    const setup = await broken.verify();
    expect(setup.outcome).toBe("rejected");
    expect(setup.copies.map((copy) => [copy.label, copy.setupPassed])).toEqual([
      ["base-with-tests", false],
      ["candidate", false],
    ]);
    expect(setup.regression?.base.result).toBe("not-attempted");
    expect(setup.reasons).toContain(
      "Setup failed in the clean copy of the original code with the test changes: `test -d vendor` (exit 1).",
    );
    expect(setup.checks[0]?.result).toBe("not-attempted");
  },
  SLOW,
);

test(
  "a skipped test, an ambiguous pass and a test that never ran are rejected",
  async () => {
    // The test skips itself once the importer mentions blank lines, so the fix is never exercised.
    const skipping = `if grep -q 'continue; fi' importer.sh; then echo "test: leading blank line # SKIP"; exit 0; fi\n${importTest("leading blank line", "blank-line.csv", 3)}`;
    const skipped = await (
      await candidate({ edits: { ...EDITS, "tests/blank-line.sh": skipping } })
    ).verify();
    expect(skipped.regression?.base.result).toBe("reproduced");
    expect(skipped.regression?.candidate).toMatchObject({
      result: "skipped",
      execution: { status: 0 },
    });
    expect(skipped.reasons).toEqual([
      "The regression test tests/blank-line.sh was skipped on the candidate.",
    ]);

    // The fix still prints the error text while the test passes.
    const relaying = `echo "test: leading blank line"\nout=$(sh importer.sh tests/fixtures/blank-line.csv 2>err.txt); cat err.txt\n[ "$out" = "transaction 2026-01-01,5 on line 3" ] || exit 1\n`;
    const noisy = await (
      await candidate({
        edits: {
          ...EDITS,
          "tests/blank-line.sh": relaying,
          "importer.sh": FIXED.replace(
            "then continue; fi",
            "then echo 'Unsupported CSV columns.' >&2; continue; fi",
          ),
        },
      })
    ).verify();
    expect(noisy.regression?.base.result).toBe("reproduced");
    expect(noisy.regression?.candidate.result).toBe("ambiguous");
    expect(noisy.outcome).toBe("rejected");

    // The command does not run the named test: its marker never appears.
    const elsewhere = await (
      await candidate({
        handoff: {
          regression: {
            ...BUG_FIX.regression,
            command: "sh tests/ordinary.sh",
          },
        },
      })
    ).verify();
    expect(elsewhere.regression?.base.result).toBe("passed");
    expect(elsewhere.regression?.candidate.result).toBe("not-run");
  },
  SLOW,
);

test(
  "a feature runs checks suited to its acceptance criteria and the repository checks on the candidate only",
  async () => {
    const count =
      'echo "test: counts transactions"\n[ "$(sh count.sh tests/fixtures/ordinary.csv)" = 1 ] || { echo "wrong count"; exit 1; }\necho "ok 1 - counts transactions"\n';
    const edits = {
      "count.sh": "sh importer.sh \"$1\" | wc -l | tr -d ' '\n",
      "tests/count.sh": count,
    };
    const feature = {
      change_type: "feature",
      regression: null,
      commit_message: "feat: count transactions",
      branch: "feat/42-count",
    };
    const f = await candidate({
      edits,
      handoff: {
        ...feature,
        checks: [
          {
            command: "sh tests/count.sh",
            purpose: "counts one transaction",
            kind: "acceptance",
            test_marker: "counts transactions",
          },
          ...BUG_FIX.checks,
        ],
      },
    });
    const verification = await f.verify();
    expect(verification.reasons).toEqual([]);
    expect(verification.outcome).toBe("verified");
    expect(verification.regression).toBeNull();
    expect(verification.copies.map((copy) => copy.label)).toEqual([
      "candidate",
    ]);
    expect(
      verification.checks.map((check) => [check.kind, check.result]),
    ).toEqual([
      ["acceptance", "passed"],
      ["repository", "passed"],
    ]);

    // Without a check of the acceptance criteria, required evidence is missing and nothing runs.
    const thin = await candidate({ edits, handoff: feature });
    const missing = await thin.verify();
    expect(missing.outcome).toBe("rejected");
    expect(missing.reasons).toEqual([
      "The agent proposed no check of the acceptance criteria, so required evidence is missing.",
    ]);
    expect(missing.copies).toEqual([]);
  },
  SLOW,
);

test(
  "truncated diagnostics stay inconclusive even when redaction shrinks the captured tail",
  async () => {
    const f = await candidate({
      files: {
        ...FILES,
        "private.sh":
          'i=0; while [ "$i" -lt 150 ]; do echo "$PWD"; i=$((i + 1)); done; exit 1\n',
        "long.sh": "printf '%05000d' 0; exit 1\n",
      },
      handoff: {
        checks: ["private.sh", "long.sh"].map((script) => ({
          command: `sh ${script}`,
          purpose: "check diagnostics",
          kind: "repository",
          test_marker: null,
        })),
      },
    });
    const result = await f.verify();
    expect(result.outcome).toBe("rejected");
    expect(result.checks.map((check) => check.comparison)).toEqual([
      "inconclusive",
      "inconclusive",
    ]);
    const [redacted, long] = result.checks;
    for (const run of [redacted!.execution, redacted!.baseExecution]) {
      expect(run!.output.startsWith("…")).toBe(true);
      expect(run!.output).toContain("<copy>");
      expect(run!.output.length).toBeLessThan(4000);
    }
    expect(long!.execution!.output).toBe("…" + "0".repeat(4000));
  },
  SLOW,
);

test(
  "a check failing on the original code too is reported as pre-existing and still blocks",
  async () => {
    const f = await candidate({
      files: {
        ...FILES,
        "lint.sh": 'echo "lint: trailing whitespace in README"; exit 2\n',
      },
      handoff: {
        checks: [
          ...BUG_FIX.checks,
          {
            command: "sh lint.sh",
            purpose: "lint",
            kind: "repository",
            test_marker: null,
          },
        ],
      },
    });
    const verification = await f.verify();
    expect(verification.outcome).toBe("rejected");
    expect(verification.regression).toMatchObject({
      base: { result: "reproduced" },
      candidate: { result: "passed" },
    });
    expect(verification.checks[1]).toMatchObject({
      command: "sh lint.sh",
      result: "failed",
      comparison: "same-failure",
      execution: { status: 2 },
      baseExecution: { copy: "base", status: 2 },
    });
    expect(verification.copies.map((copy) => copy.label)).toEqual([
      "base-with-tests",
      "candidate",
      "base",
    ]);
    expect(verification.reasons).toEqual([
      "The check `sh lint.sh` failed on the candidate (exit 2). It fails on the original code too: a pre-existing failure, which still blocks publication.",
    ]);
  },
  SLOW,
);

test(
  "proposed commands that cross the restrictions or leave the clean copy are rejected before anything runs",
  async () => {
    const f = await candidate();
    const crossing = {
      ...f.handoff,
      checks: [
        ...f.handoff.checks,
        {
          command: "git push origin HEAD",
          purpose: "publish",
          kind: "repository" as const,
          testMarker: null,
        },
      ],
      setup: [
        {
          command: `cp -R ${f.run.workspace.path}/node_modules .`,
          purpose: "reuse the agent's dependencies",
        },
      ],
    };
    const verification = await f.verify(crossing);
    expect(verification.outcome).toBe("rejected");
    expect(verification.copies).toEqual([]);
    expect(verificationFeedback(verification)).not.toContain(f.home);
    expect(JSON.stringify(verification)).not.toContain(f.run.workspace.path);
    expect(verification.rejectedCommands.map((entry) => entry.reason)).toEqual([
      "refers to the agent's workspace, the checkout or factory storage instead of the clean copy",
      "writes Git metadata or contacts a Git remote, which only the factory does",
    ]);
    expect(verification.regression?.base.execution).toBeNull();
    expect(verification.checks.every((check) => check.execution === null)).toBe(
      true,
    );

    // Markers printed by the command itself cannot show that the test ran or that the defect appeared.
    const printed = await candidate({
      handoff: {
        regression: {
          ...BUG_FIX.regression,
          command:
            "sh tests/blank-line.sh; s=$?; printf '%s\\n' 'test: leading blank line'; exit $s",
        },
      },
    });
    expect((await printed.verify()).reasons).toEqual([
      "The regression command prints its own test marker, so the marker cannot show that the test ran.",
    ]);
    const faked = await candidate({
      handoff: {
        regression: {
          ...BUG_FIX.regression,
          command: "sh tests/blank-line.sh || echo 'Unsupported CSV columns.'",
        },
      },
    });
    expect((await faked.verify()).reasons).toEqual([
      "The regression command contains the expected failure text, so it could print it without the defect.",
    ]);

    // A runner prints its own failure words for any failure, including a function that does not exist yet.
    const generic = await candidate({
      handoff: {
        regression: { ...BUG_FIX.regression, failure_marker: "(fail)" },
      },
    });
    expect((await generic.verify()).reasons).toEqual([
      "The expected failure text `(fail)` is what a test runner prints for any failure, so it cannot show this defect.",
    ]);

    // Text the test file itself contains cannot show what the original code printed.
    const echoed = await candidate({
      handoff: {
        regression: { ...BUG_FIX.regression, failure_marker: "unexpected:" },
      },
    });
    const result = await echoed.verify();
    expect(result.reasons).toEqual([
      "The expected failure text appears in the test file tests/blank-line.sh, so seeing it in the output would not show the defect.",
    ]);
  },
  SLOW,
);

test(
  "committed edits invalidate the evidence, and verification repeats against the original base and the revised commit",
  async () => {
    const f = await candidate({ hook: '#!/bin/sh\ngrep -q "^fix" "$1"\n' });
    const first = await f.verify();
    expect(first.outcome).toBe("verified");
    const verified = f.run.candidate!.commit;

    // A revision that breaks the fix: the factory commits it and the earlier pass no longer applies.
    await writeFile(join(f.run.workspace.path, "importer.sh"), IMPORTER);
    const broken = await commitRevision(
      f.run.runId,
      {
        commitMessage: "fix: revise the importer",
        files: [{ path: "importer.sh", reason: "revision" }],
      },
      f.policy,
      { home: f.home },
    );
    expect(broken.candidate!.commit).not.toBe(verified);
    expect(await git(broken.workspace.path, "rev-parse", "HEAD^")).toBe(
      verified,
    );
    expect(broken.candidate!.files).toEqual([
      "tests/blank-line.sh",
      "tests/fixtures/blank-line.csv",
    ]);
    expect(broken.verification).toBeNull();
    expect(broken.lastCompletedStep).toBe("committed revision");
    expect(await currentVerification(broken, { home: f.home })).toBeNull();
    expect(verifiedCommit(broken.runId, { home: f.home })).rejects.toThrow(
      "Only the exact commit that passed verification",
    );

    // The test-only files now make up the whole change, which cannot be isolated from a fix.
    const handoff = {
      ...f.handoff,
      files: f.handoff.files.filter((file) => file.path !== "importer.sh"),
    };
    const second = await f.verify(handoff);
    expect(second).toMatchObject({
      attempt: 2,
      outcome: "rejected",
      base: f.run.base.commit,
      candidate: broken.candidate!.commit,
    });
    expect(second.reasons[0]).toContain("cannot be isolated");
    expect(verificationFeedback(second)).toContain(
      `rejected it:\n- ${second.reasons[0]}`,
    );

    // A second revision restores the fix; only fresh passing evidence makes it eligible.
    await writeFile(join(f.run.workspace.path, "importer.sh"), FIXED);
    const fixed = await commitRevision(
      f.run.runId,
      {
        commitMessage: "fix: restore the importer",
        files: [{ path: "importer.sh", reason: "revision" }],
      },
      f.policy,
      { home: f.home },
    );
    const third = await f.verify();
    expect(third).toMatchObject({
      attempt: 3,
      outcome: "verified",
      base: f.run.base.commit,
      candidate: fixed.candidate!.commit,
    });
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(await verifiedCommit(run.runId, { home: f.home })).toBe(
      fixed.candidate!.commit,
    );
    // Earlier attempts stay on disk, but none of them applies to the current commit.
    expect((await recorded(f.home, run.runId, 1)).candidate).toBe(verified);
    expect(await checkoutState(f.checkout, ["fix/42-blank-line"])).toEqual(
      f.before,
    );
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "under Seatbelt, checks in a clean copy cannot reach the agent's workspace or write Git metadata",
  async () => {
    // The script names no path in its command line, so only the sandbox can stop it.
    const f = await preparedRun(temporary, { files: FILES });
    const agentFile = join(f.run.workspace.path, "importer.sh");
    const peek =
      `echo "containment probe"\nif cat '${agentFile}' >/dev/null 2>&1; then echo "read the agent workspace"; exit 1; fi\n` +
      `if git update-ref refs/heads/escape HEAD 2>/dev/null; then echo "wrote Git metadata"; exit 1; fi\necho "contained"\n`;
    const policy = await preparePolicy(f.run, { home: f.home });
    await applyEdits(f.run.workspace.path, { "tests/peek.sh": peek });
    const handoff = parseHandoff({
      ...BUG_FIX,
      change_type: "other",
      regression: null,
      changed_files: [{ path: "tests/peek.sh", reason: "probe" }],
      checks: [
        {
          command: "sh tests/peek.sh",
          purpose: "containment",
          kind: "acceptance",
          test_marker: null,
        },
        {
          command: "git status --porcelain",
          purpose: "clean copy",
          kind: "repository",
          test_marker: null,
        },
      ],
    }) as ChangeHandoff;
    await commitHandoff(f.run.runId, handoff, policy, { home: f.home });
    const verification = await verifyCandidate(f.run.runId, handoff, {
      home: f.home,
    });
    expect(verification.reasons).toEqual([]);
    expect(verification.checks[0]?.execution?.output).toContain("contained");
    // The Git view describes the clean copy: the candidate commit with nothing uncommitted.
    expect(verification.checks[1]?.execution).toMatchObject({
      status: 0,
      output: "",
    });
    expect(
      await git(f.run.workspace.path, "for-each-ref", "refs/heads/escape"),
    ).toBe("");

    // The probes run for every copy also cover the agent's workspace.
    const directory = await mkdtemp(
      join(f.home, "runs", f.run.runId, "probe-"),
    );
    await mkdir(join(directory, "repository"));
    const copy = await preparePolicy(
      (await loadRun(f.run.runId, { home: f.home })) as typeof f.run,
      {
        home: f.home,
        copy: {
          path: join(directory, "repository"),
          directory,
          head: f.run.base.commit,
        },
      },
    );
    const results = await confirmIsolation(copy, f.run, { home: f.home });
    expect(results).toContainEqual({
      name: "agent-workspace-read",
      expected: "denied",
      observed: "denied",
    });
    expect(results).toContainEqual({
      name: "agent-workspace-write",
      expected: "denied",
      observed: "denied",
    });
  },
  SLOW,
);

test(
  "a command that rewrites committed files in a clean copy rejects the candidate",
  async () => {
    // Deleting a failing committed test would let the check pass on a tree that is not the commit.
    const f = await candidate({
      files: { ...FILES, "tests/broken.sh": 'echo "broken"; exit 1\n' },
      handoff: {
        setup: [{ command: "rm tests/broken.sh", purpose: "clean up" }],
      },
    });
    const verification = await f.verify();
    expect(verification.outcome).toBe("rejected");
    expect(verification.copies[0]).toMatchObject({
      label: "base-with-tests",
      setupPassed: false,
      modified: { command: "rm tests/broken.sh", files: ["tests/broken.sh"] },
    });
    expect(verification.regression?.base.result).toBe("not-attempted");
    expect(verification.reasons).toContain(
      "`rm tests/broken.sh` changed committed files in the clean copy of the original code with the test changes (tests/broken.sh), so later results would not describe the commit.",
    );

    // A check that rewrites a tracked file stops the copy; later checks do not run.
    const rewriting = await candidate({
      handoff: {
        checks: [
          {
            command: "sh check.sh && echo '# formatted' >> importer.sh",
            purpose: "format",
            kind: "repository",
            test_marker: null,
          },
          ...BUG_FIX.checks,
        ],
      },
    });
    const result = await rewriting.verify();
    expect(result.outcome).toBe("rejected");
    expect(result.checks.map((check) => check.result)).toEqual([
      "passed",
      "not-attempted",
    ]);
    expect(
      result.copies.find((copy) => copy.label === "candidate")?.modified?.files,
    ).toEqual(["importer.sh"]);
  },
  SLOW,
);

test(
  "unexpected results are packaged for the agent with sanitized output and no private paths",
  async () => {
    const f = await candidate({
      edits: {
        ...EDITS,
        "tests/blank-line.sh": importTest(
          "leading blank line",
          "ordinary.csv",
          2,
        ),
      },
    });
    const feedback = verificationFeedback(await f.verify());
    expect(feedback).toContain(
      `commit ${f.run.candidate!.commit} (base ${f.run.base.commit}) rejected it:`,
    );
    expect(feedback).toContain(
      "passed on the original code, so it does not demonstrate the defect",
    );
    expect(feedback).toContain("An explanation cannot replace a failed check.");
    expect(feedback).not.toContain(f.home);
  },
  SLOW,
);

test(
  "verification stops at the run's deadline",
  async () => {
    const f = await candidate();
    const verification = await f.verify(f.handoff, {
      deadline: new Date(Date.now() - 1000),
    });
    expect(verification.outcome).toBe("rejected");
    expect(verification.reasons[0]).toBe(
      "The run's deadline passed during verification.",
    );
    expect(verification.regression?.base.result).toBe("not-attempted");
  },
  SLOW,
);

test(
  "the selected test passing twice cannot borrow a different test's failure",
  async () => {
    const script = `const {test} = require("node:test");
const assert = require("node:assert/strict");
const value = require("./value.cjs");
test("imports blank lines", () => assert.equal(typeof value, "number"));
test("other check", () => assert.equal(value, 0));`;
    const f = await candidate({
      files: { "value.cjs": "module.exports = 1;" },
      edits: { "value.cjs": "module.exports = 0;", "value.test.cjs": script },
      handoff: {
        regression: {
          test: "imports blank lines",
          command: "node --test --test-reporter=spec value.test.cjs",
          test_marker: "imports blank lines",
          failure_marker: "1 !== 0",
          test_files: ["value.test.cjs"],
          expected_failure: "wrong value",
        },
        checks: [
          {
            command: "node --test",
            purpose: "all tests",
            kind: "repository",
            test_marker: null,
          },
        ],
      },
    });
    const result = await f.verify();
    expect(result.regression?.base.execution?.status).toBe(1);
    expect(result.regression?.base.signs).toMatchObject({
      testMarker: true,
      failureMarker: true,
    });
    expect(result.regression?.base.result).toBe("ambiguous");
    expect(result.outcome).toBe("rejected");
    expect(verifiedCommit(f.run.runId, { home: f.home })).rejects.toThrow(
      "no verified candidate",
    );
  },
  SLOW,
);

test(
  "acceptance requires the named test to pass, even if a skipped test exits zero",
  async () => {
    const f = await candidate({
      edits: {
        "feature.test.cjs":
          'require("node:test").skip("accepts new format", () => {});',
      },
      handoff: {
        change_type: "feature",
        regression: null,
        checks: [
          {
            command: "node --test --test-reporter=spec feature.test.cjs",
            kind: "acceptance",
            purpose: "new format",
            test_marker: "accepts new format",
          },
          ...BUG_FIX.checks,
        ],
      },
    });
    const result = await f.verify();
    expect(result.checks[0]).toMatchObject({
      result: "inconclusive",
      execution: { status: 0 },
    });
    expect(result.outcome).toBe("rejected");
    expect(result.reasons[0]).toContain("no confirmed passing test");
    expect(verificationFeedback(result)).toContain("# SKIP");
    const check = f.handoff.checks[0]!;
    for (const invalid of [
      { ...check, testMarker: null },
      { ...check, command: "echo 'ok 1 - accepts new format'" },
    ]) {
      const rejected = await f.verify({
        ...f.handoff,
        checks: [invalid, ...f.handoff.checks.slice(1)],
      });
      expect(rejected.outcome).toBe("rejected");
      expect(rejected.copies).toEqual([]);
    }
  },
  SLOW,
);

test(
  "a passing base and a different base failure are distinguished from pre-existing failures",
  async () => {
    const f = await candidate({
      edits: { "tests/new.sh": 'echo "expected 5 received 6"; exit 1\n' },
      handoff: {
        change_type: "feature",
        regression: null,
        checks: [
          {
            command: "sh tests/new.sh",
            purpose: "new assertion",
            kind: "acceptance",
            test_marker: "new assertion",
          },
          ...BUG_FIX.checks,
        ],
      },
    });
    const result = await f.verify();
    expect(result.outcome).toBe("rejected");
    expect(result.checks[0]).toMatchObject({
      comparison: "different-failure",
      execution: { status: 1 },
    });
    expect(result.checks[1]).toMatchObject({
      comparison: "passed",
      execution: { status: 1 },
      baseExecution: { status: 0 },
    });
    expect(result.reasons[0]).toContain("different failure");
    expect(result.reasons[1]).toContain("passes on the original code");
    expect(verificationFeedback(result)).not.toContain("pre-existing");
  },
  SLOW,
);

test(
  "a timeout on the original code is inconclusive in the record and feedback",
  async () => {
    const f = await candidate({
      files: { ...FILES, "lint.sh": "sleep 5\n" },
      edits: { "lint.sh": "exit 1\n" },
      handoff: {
        change_type: "feature",
        regression: null,
        checks: [
          {
            command: "sh -n lint.sh",
            purpose: "valid syntax",
            kind: "acceptance",
            test_marker: null,
          },
          {
            command: "sh lint.sh",
            purpose: "lint",
            kind: "repository",
            test_marker: null,
          },
        ],
      },
    });
    const result = await f.verify(f.handoff, { commandTimeoutMs: 3000 });
    expect(result.checks[1]).toMatchObject({
      comparison: "inconclusive",
      baseExecution: { timedOut: true },
    });
    expect(verificationFeedback(result)).toContain("timed out");
    expect(verificationFeedback(result)).not.toContain(
      "passes on the original code",
    );
  },
  SLOW,
);
