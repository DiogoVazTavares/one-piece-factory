# Independent verification

**Issue [#7](https://github.com/DiogoVazTavares/one-piece-factory/issues/7) · macOS · Codex CLI 0.178.**

The agent designs the checks and the regression test and explains the expected failure. The factory runs them itself and decides from what it observes whether the exact candidate commit may be published. The agent's report never counts as verification.

## What the agent supplies

The handoff (`HANDOFF_SCHEMA` in `src/handoff.ts`) carries the plan:

| Field        | Purpose                                                                                                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setup`      | Commands that prepare a fresh copy, such as `pnpm install --frozen-lockfile`. They run first in every copy, including the original code.                                                                                                                                                                                                         |
| `checks`     | Each command is marked `acceptance` (shows the issue's acceptance criteria) or `repository` (the repository's own tests, linters and type checks). For a test-based acceptance check, set `test_marker` to the unique test name on the passing result line. Use `null` for repository checks and non-test acceptance checks such as compilation. |
| `regression` | For a bug fix: the test, one command that runs only that test, the test-only files, the expected failure in prose, and two exact markers. `test_marker` is printed whenever the test runs, such as its name. `failure_marker` is printed on the original code and shows the defect.                                                              |

## What the factory does

`verifyCandidate` in `src/verify.ts` runs after the factory commits the candidate.

1. **Inspect the commit.** The branch must still point at the recorded candidate, the candidate must descend from the recorded base, and its files must match the run record and the agent's list.
2. **Check the plan.** Each command is checked against the [execution policy](execution-policy.md). The preflight checks executable names, including absolute paths, and permits only recognised local Git reads such as `git branch --show-current`. It rejects Git writes and remote operations such as `git ls-remote`, along with `gh`, `ssh`, `sudo`, `codex`, absolute paths outside system locations, and any mention of the agent's workspace, the checkout or factory storage. The test-only files must be part of the commit and must not be the whole change. The failure marker must not appear in the test files themselves, since some runners print a failing test's source. It must not appear in the command either, and must say more than a runner's generic failure words such as `(fail)`, `FAIL`, `1 failed` or `AssertionError`. A command that prints its own test marker with `echo` or `printf` is rejected. A change needs at least one repository check, plus an acceptance check unless a regression test covers it. Any problem rejects the candidate before anything runs.
3. **Build clean copies.** Each copy is built from commit objects under `runs/<run-id>/verification/<attempt>-<copy>/`, with a temporary index and object directory that the sandbox cannot reach. Neither the agent's worktree, its index nor the shared object store is written, so uncommitted files never reach a check. After each setup command, the regression test and each check, the factory confirms that no committed file changed. A command that changes one stops that copy and rejects the candidate, since later results would no longer describe the commit. Untracked output, such as installed dependencies, is allowed. Each copy gets its own private home, temporary directory, Codex configuration and Git view, so nothing the agent installed or cached carries over. The isolation probes run again for every copy. They also confirm the copy cannot read or write the agent's workspace. For a repository that uses Bun, the [Bun probe](execution-policy.md#codex-session) runs again too. Copies are removed afterwards.
4. **Reproduce the defect.** For a regression test, the factory applies only the test files from the candidate to a copy of the base, runs the setup and then the test command. The test must exit nonzero and show both markers. A pass for the named test, another test result, a multiple-test summary, a skip or a signal invalidates the reproduction.
5. **Confirm the fix.** On a copy of the candidate, after setup, the same command must exit 0, print the test marker, show no skip, not report that no tests ran and not print the failure marker. Every proposed check must exit 0. Test-based acceptance checks also require an explicit pass for the named test. A skip, no tests or zero passes leaves that evidence inconclusive.
6. **Classify failed checks.** A check that fails on the candidate runs again on a copy of the base. A base pass, a matching failure, a different failure and an inconclusive comparison are recorded separately. A failure qualifies as pre-existing only when exit statuses match and complete, nonempty sanitized diagnostics agree after normalization. The comparison ignores Bun result and summary timings and six-character alphanumeric suffixes on temporary directories identified by an explicit `mkdtemp` error. It applies the same substitution to matching `path` fields. The record and correction feedback retain the original sanitized diagnostics. Output truncated during capture or after redaction makes the comparison inconclusive. Timeouts and signals leave the comparison inconclusive. Every candidate failure still blocks publication.

The candidate is **verified** only if every step succeeds. Anything else rejects it with factory-written reasons. That includes a test that passes on both versions, a skipped test, a test that never ran, a setup error, a missing dependency, an ambiguous pass, a timeout and the run's deadline.

| Observation                             | Original code with the test changes                     | Candidate             |
| --------------------------------------- | ------------------------------------------------------- | --------------------- |
| Exit 0                                  | Rejected: does not show the defect                      | Required              |
| Test marker missing                     | Rejected: the test did not run                          | Rejected              |
| Skip on the test's line                 | Rejected                                                | Rejected              |
| Nonzero exit without the failure marker | Rejected: another failure, such as a missing dependency | Rejected              |
| Failure marker present                  | Required                                                | Rejected as ambiguous |

Choose a reporter that prints the test name beside its result. The verifier recognises Node spec and TAP output, Bun, Jest and verbose pytest result lines. A standalone shell regression can announce a single `test: name` line and use its exit code as the result. For a shell acceptance test, print a TAP pass such as `ok 1 - counts transactions` after the assertions succeed.

Quoted filter echoes do not count as results. The verifier checks for skips on the named result line and reads runner summaries. Zero passes are expected when the one regression fails on the base. Zero tests mean the runner supplied no evidence.

## Records

Each attempt is written to `runs/<run-id>/verification/<attempt>.json` and never overwritten. The initial record format uses schema 1. The factory rejects records with an unknown schema.

The factory reads stdout and stderr incrementally. Each stream retains an 8,192-character tail and at most 65,536 characters of an unfinished line. A longer line makes test evidence inconclusive. The factory redacts private paths in commands and rejection reasons before saving or reporting them.

Each record includes

- the base and candidate commit IDs, branch and files;
- each copy's commit, the tree it actually held and any command that changed committed files;
- every command, the copy and step it ran in, its exit status, signal, timeout and duration;
- the last 4,000 characters of its output, with control characters replaced and private paths shown as `<copy>`, `<workspace>`, `<checkout>`, `<factory>` or `~`;
- the markers seen, the regression and check results, any rejected commands and the reasons.

The agent's summary, expected failure, evidence, self-review and risks are kept in a separate `agent` section. `run.json` points to the latest attempt with `verification: { attempt, candidate, outcome, file }`. That pointer is valid only for the commit it names.

## Revisions and invalidation

`commitRevision` in `src/handoff.ts` commits follow-up edits on top of the candidate, on the same branch, with the same file checks and hooks as the first commit. Before staging, it clears the run's verification pointer. The new commit becomes the candidate. Verification must then run again, against the original base and the revised commit. Earlier attempts stay on disk as history but apply to no current commit.

`verifiedCommit(runId)` reads the run record afresh. It returns the candidate only if the current attempt verified that exact commit and the branch still points at it. Publication ([#9](https://github.com/DiogoVazTavares/one-piece-factory/issues/9)) will rely on it. `verificationFeedback` turns a rejection into text for the agent: the reasons and sanitized diagnostics from the candidate and any base comparison. The factory returns it to the agent for [one correction](#one-correction).

## One correction

Issue [#8](https://github.com/DiogoVazTavares/one-piece-factory/issues/8). `implementIssue` in `src/implement.ts` gives a rejected candidate one correction, using `src/correction.ts`:

1. **Check that a correction may start.** The run must have recorded the Codex session ID as a UUID, must not have used its correction already and must still be before its deadline. Otherwise the run fails with the rejection and why no correction started.
2. **Record the request.** The prompt holds the rejection, the `verificationFeedback` and the rules for the correction. It is written to `runs/<run-id>/agent/correction/feedback.md`. `run.json` records `correction` with the session ID, the rejected candidate and attempt, and the prompt file. This record makes the run's one correction used, even if the session then fails.
3. **Resume the same session.** `codex exec resume <session-id>` runs with the same execution policy, arguments, sandbox home and remaining deadline as the first turn. The factory never uses `--last`. Codex must confirm the recorded session ID. A missing or different ID fails the correction, and the record retains the ID Codex actually reported. The agent's Git view now shows the candidate commit, so `git status` and `git diff` show only new edits. Events and the result go to `agent/correction/`. The session record is kept in `correction.agent`.
4. **Validate the revised handoff.** It uses the same schema. The branch and change type must stay the same. Every earlier check must retain its kind, command and test marker. The agent may add checks and revise setup and the regression test. The regression test is then reproduced again on the original code. A bug fix keeps its regression test. Every workspace edit since the candidate must be listed, or must restore a candidate file to the original code. Before hooks or a commit, the factory compares the staged tree with the original base and checks that the resulting file list matches the revised handoff. A question, a result with no edits or an unexplained edit stops the run. An explanation alone cannot overturn a failed check.
5. **Commit and verify again.** `commitRevision` commits the edits on the same branch with the same file checks and hooks and clears the verification pointer. `verifyCandidate` then repeats every step, from inspecting the commit to the regression test and checks, against the original base and the new commit. Only this new attempt can make the run eligible for publication.

If the corrected commit is rejected again, or its evidence is inconclusive, the run fails with the new reasons and keeps the workspace. No second correction starts. If the correction step fails before verification, the run's failure reason includes the first rejection.

## Limits

- Markers are matched as plain text in stdout and stderr. A command that hides its output, or a runner that prints neither the test's name nor its failure, cannot be verified. The agent must choose a command or reporter that prints both. Generic failure words come from a fixed list. An unusual runner's generic text, or a marker that describes a setup error rather than the defect, can still get through, so the record keeps each command's output for review.
- The test files are taken from the candidate as whole files, as the agent lists them. A file that mixes test and production changes cannot be isolated this way: the reproduction then usually fails without the expected text. The factory does not judge whether a listed file is really a test. A reviewer should check the list, which the CLI and the record show.
- The static command check handles simple shell commands, common wrappers and literal shell invocations. It cannot resolve dynamic expansions or inspect every script. The sandbox enforces the policy regardless, including for scripts that commands call.
- Every copy repeats the setup, so dependencies download once per copy within the run's 60-minute deadline. Each command is limited to 15 minutes. In `one-piece run`, verification commands are tracked by the run supervisor. Ctrl+C, the deadline or quota exhaustion stop them like any other stage, and the run records `stoppedBy` instead of a verification verdict.
- Pre-existing failures are classified only for proposed checks that fail on the candidate. A failing setup is not rerun on the original code.
