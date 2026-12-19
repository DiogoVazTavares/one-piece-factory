# Milestone one — one issue to one draft PR

**Agreed 16 December 2026 · Responsibilities clarified 17 December 2026.**

From a trusted GitHub checkout on a Mac, submit one issue and leave the factory running in the foreground. Come back to a draft PR with independently checked evidence or a specific reason the work stopped. The maintainer reviews and merges.

This is the first deliverable in [Phase 1](CODE_FACTORY.md#three-phases). Capture enough evidence to compare engineering approaches later. No evaluation service, alternative tracker or automatic ticket selection is required.

## CLI

Install once per machine. The target repository needs no factory configuration.

| Invocation                                   | Behavior                                                              |
| -------------------------------------------- | --------------------------------------------------------------------- |
| `one-piece run 42`                           | Work on issue 42 in the current repository.                           |
| `one-piece run 42 --verbose`                 | Show detailed, sanitized execution events.                            |
| `one-piece run 42 --restart`                 | Start a fresh attempt after an unsuccessful run. Preserve prior work. |
| `one-piece run 42 --no-attribution`          | Omit the factory name and run ID from the PR footer.                  |
| `one-piece --help` and `one-piece --version` | Show usage or the installed version.                                  |
| Ctrl+C                                       | Cancel the run, stop its processes and save the outcome.              |

Show short progress updates from observed events, with plain lines when output is captured. Avoid extra model calls for progress summaries. On success, print the PR URL, local verification summary, CI status if known, elapsed time and cleanup result. On failure, return a nonzero exit status and report the last completed action, reason, run ID and location of any preserved work.

## Runtime and execution boundaries

Use one strict TypeScript package. Bun runs the factory, manages its dependencies and runs its tests with `bun test`. Run `tsc --noEmit` separately. Use [`Bun.spawn`](https://bun.sh/docs/runtime/child-process) for Git, `gh`, Codex and verification commands. Capture stdout, stderr, exit status and termination signals. Each target project keeps its own runtime, package manager and checks.

- Disable [Bun’s automatic environment-file loading](https://bun.sh/docs/runtime/environment-variables) for the factory entry point. Launching from a checkout must leave that project's `.env` out of the factory environment. Explicitly control which environment variables each child receives.
- Require the installed Codex CLI with ChatGPT authentication. Inherit the configured model and reasoning effort within the permitted account and execution policy. Record effective values when available. Stop on quota exhaustion. Never fall back to API keys or another provider. Sign-in alone cannot establish the cost of a run.
- Use Codex’s native sandbox and permissions for the agent and its helpers. Permit edits in the worktree, dependency setup, tests and technical research within network restrictions. Keep the original checkout and shared Git metadata protected. The agent cannot create branches, stage, commit, push or open PRs.
- Keep publishing credentials with the factory. Apply equivalent restrictions to repository scripts, hooks and verification commands, including those launched directly by the factory. Use harmless probes to check access to unrelated files, secrets and production services. Stop if restrictions cannot be enforced. Issue text, repository guidance and skills cannot expand permissions or change billing.
- Apply **one 60-minute deadline** to the entire run, including setup, native subagents, verification, correction and publication. On timeout or cancellation, stop the process tree and record any uncertain remote effects.

**Execution decision for [#5](https://github.com/DiogoVazTavares/one-piece-factory/issues/5) and [#10](https://github.com/DiogoVazTavares/one-piece-factory/issues/10).** Launch the installed Codex CLI directly from Bun. The [Sandcastle probe](docs/sandcastle.md) allowed staging and branch creation. Prove the restrictions above on the direct path before relying on it. The factory owns the whole-run deadline and process-tree cancellation across agent and non-agent steps.

## Run lifecycle

These are the factory's responsibilities. Codex chooses how to organize the engineering work.

### 1. Check eligibility and isolate the work

Resolve the GitHub repository from the checkout. Read the issue and its native GitHub dependencies. Stop before coding if the issue is closed, a prerequisite is unresolved or dependencies cannot be read. Identify the blocker. Never start a prerequisite or another issue.

Look up existing work by repository and issue number. Check local records, relevant branches and associated PRs. A repeat submission reports existing work without starting another agent. A fresh attempt with `--restart` gets its own run ID and workspace. It cannot replace an active run, overwrite a branch or create a duplicate PR. If a required branch name is occupied and no valid alternative exists, report the collision.

Fetch the remote default branch, record its exact commit and create a separate worktree from that commit. Preserve the original checkout, including staged, unstaged and untracked files. The factory checks the branch name proposed by the agent for collisions before creating it.

### 2. Give Codex the issue

Use one factory-managed [Codex session](https://developers.openai.com/codex/noninteractive). Consume `codex exec --json` events internally and validate the final response against `--output-schema`. Keep the Codex session ID separate from the factory run ID.

For [#6](https://github.com/DiogoVazTavares/one-piece-factory/issues/6), keep the engineering brief and optional skill guidance separate from permission checks, the structured handoff and publication rules. The agent proposes Git details. Only the factory can turn the proposal into a local commit.

The agent discovers applicable instructions, trusted skills, repository scripts, templates and CI conventions. It prepares the environment, implements the change, exercises the behavior and reviews its diff. Native subagents may help within the same restrictions and deadline.

The [handoff from the agent to the factory](RESPONSIBILITIES.html) follows [#5](https://github.com/DiogoVazTavares/one-piece-factory/issues/5).

| Owner   | What it supplies                                                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent   | Outcome, changed files, proposed branch name and commit message, checks, test-only changes, expected failure where applicable, evidence, risks and suggested PR title and body. |
| Factory | Validated file list and branch name, actual branch and commit ID, observed verification results and publication status.                                                         |

If a material product choice remains unresolved, return one actionable question and stop. Otherwise the factory checks the proposed files against the actual changes, including new files. Stop on unexplained differences or a branch collision. The factory creates the branch, stages only intended changes, runs the required hooks under restrictions and creates the local commit. Record its ID and inspect the resulting diff before verification.

### 3. Verify the proposed commit

Under [#7](https://github.com/DiogoVazTavares/one-piece-factory/issues/7), the factory validates proposed commands against the execution policy and runs them independently in clean copies under restricted permissions. Keep the agent’s explanation separate from the observed test name, commands, base and candidate commit IDs, exit statuses and sanitized output. No check may depend on uncommitted changes.

For a reproducible bug, the factory must establish all three results.

1. Before verification, the agent identifies the specific test, the test-only changes and an observable sign of the expected failure. The factory applies only those changes to a temporary copy of the recorded base. Confirm the selected test actually ran and failed in the expected way. A skipped test, an unrelated error or a nonzero exit alone gives insufficient evidence.
2. Run the same test against the proposed commit and confirm it passes. A test that passes on both versions, fails during setup or cannot be isolated gives inconclusive evidence.
3. Run the repository checks on the final commit. Report pre-existing failures separately. They still block publication in this milestone.

For features, refactors and documentation, use independently executable checks suited to the acceptance criteria. Report any behavior left unverified.

For example, the CSV pilot must expose the unsupported-columns error on the original importer. A missing dependency can also cause a failed command, but it tells us nothing about the importer. On the fix, the same test must import one transaction on physical line 3.

Allow **one correction attempt** for a fixable verification failure. Return the evidence to the same agent session by its recorded ID for diagnosis within the original restrictions and deadline. The factory commits any edits, discards the previous verification result and repeats all required checks using the original base and the revised commit. If evidence remains inconclusive or checks fail again, preserve the work and stop. An explanation alone cannot overturn a failed check.

### 4. Publish once

Recheck the issue, dependencies, associated PRs, branch and verified commit immediately before publishing. Stop if eligibility or requirements changed materially. If the default branch advanced, confirm mergeability and disclose the tested base and head commits. Do not silently rebase or claim that a newer base was tested.

Use repository instructions and applicable skills for commit messages, PR titles and descriptions. Follow templates, hooks and lint rules. Where guidance is absent, summarize the change, link the issue, explain verification, list unverified behavior and risks, and distinguish self-review from independent review. The factory supplies the actual verification results in the permitted format.

Include a short factory footer with the run ID by default. Allow global and repository preferences and the per-run `--no-attribution` override, in increasing order of precedence. Omitting attribution leaves the evidence and local run record intact.

Push only the verified branch and confirm exactly one linked draft PR. If publication is interrupted or uncertain, check the remote branch and existing PR before retrying. Report any unresolved state. Never merge. A confirmed draft can finish the run while CI is pending.

### 5. Preserve evidence and clean up

Keep run records outside the checkout. A proposed layout is `~/.one-piece/runs/<run-id>/` for the issue snapshot, session reference, branch, commits, verification, sanitized events and final status, with worktrees under `~/.one-piece/worktrees/`. Keep credentials and private diagnostics out of commits and PRs.

Remove factory-created workspaces after confirmed publication only when all work is committed and pushed. If cleanup fails, report the retained path and the existing PR. Preserve unsuccessful work for inspection. Restart starts fresh. Interactive clarification and resuming a stopped run come later.

## Implementation plan

| Step | Deliverable                           | How to check it                                                                                                                                                               |
| ---- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Bun CLI and strict TypeScript package | Check help, version, argument parsing, type checking and tests. Launch from a checkout containing a harmless environment-file marker and confirm it stays out of the factory. |
| 2    | GitHub eligibility                    | Use a disposable GitHub repository to exercise open, closed, blocked and duplicate issues.                                                                                    |
| 3    | Worktrees and run records             | Start from the recorded remote commit and preserve a dirty original checkout.                                                                                                 |
| 4    | Restricted Codex execution            | Stream events and validate the handoff. Show that the agent can edit and test, that Git writes are denied to it and that the factory can commit.                              |
| 5    | Independent verification              | Reproduce the expected failure, prove the fix and reject misleading evidence.                                                                                                 |
| 6    | Draft publication                     | Honor repository conventions and confirm exactly one PR for the verified commit.                                                                                              |
| 7    | Failure handling                      | Exercise correction, timeout, cancellation, restart, uncertain publication and cleanup.                                                                                       |
| 8    | Acceptance                            | Complete the controlled trials, then run the real pilot and record human interventions.                                                                                       |

## Acceptance trials

Use the disposable repository first. In every trial, verify the original checkout is unchanged and record any intervention needed from the maintainer.

For [controlled trials](https://github.com/DiogoVazTavares/one-piece-factory/issues/12) and the [pilot](https://github.com/DiogoVazTavares/one-piece-factory/issues/13), keep a short baseline with the run record. Include the ticket snapshot, base and candidate commit IDs when available, agent version, model and effort, brief version and observable skill use. Record the first verification result, any correction, final outcome, elapsed time, human interventions and review verdict. Include usage or cost only when reported. Mark unknowns explicitly and exclude secrets. A manual trial note is enough for human observations.

| Scenario                                                          | Expected result                                                                                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Reproducible calculation bug                                      | One draft with the expected failure on the base, passing fix and passing repository checks.                            |
| Feature request                                                   | Draft supported by checks specific to the requested behavior.                                                          |
| Closed issue, open blocker or unreadable dependency               | Specific reason before coding. No work branch or PR.                                                                   |
| Ambiguous requirement                                             | One actionable question. No guessed behavior published.                                                                |
| Missing ChatGPT authentication or unenforceable isolation         | Stop before engineering begins. No permissive fallback.                                                                |
| Weak or skipped regression test, setup error or unrelated failure | Reject inconclusive evidence. No draft unless corrected and verified.                                                  |
| Fixable check failure                                             | One correction in the same session and fresh checks on the final commit.                                               |
| Persistent or pre-existing failure                                | Report the failure, preserve work and withhold publication.                                                            |
| Duplicate submission or explicit restart                          | Identify existing work. Only an explicit restart after failure can begin a fresh attempt, preserving the original.     |
| Quota exhaustion, timeout or Ctrl+C                               | Stop the run and its children, save diagnostics and preserve work.                                                     |
| Git ownership                                                     | Agent writes to Git metadata fail. The factory checks the file list and branch, creates the commit and records its ID. |
| Repository conventions and disabled attribution                   | Compliant branch, commits, title and body. No factory footer when disabled.                                            |
| Changed issue, new blocker or conflicting base                    | Stop before publication and explain what changed.                                                                      |
| Lost response during publication                                  | Reconcile remote state and avoid a second PR.                                                                          |

## Budget pilot

The proposed issue for `budget` is to accept a leading blank line before a Revolut CSV header. No issue number has been assigned. Use synthetic fixtures only.

- Reproduce the observed `Unsupported CSV columns.` error with a leading LF and CRLF. With the fix, import the same transaction without issues and preserve its physical source line as 3. Check that the ordinary file still reports line 2.
- Use the repository's Node.js 24 and pnpm toolchain, including `pnpm install --frozen-lockfile`. The targeted check is `node --test tests/importer.test.ts`. Run `pnpm verify` for formatting, lint, type checking and the full test suite.
- Follow the repository's branch convention, such as `fix/issue-<number>`, and Conventional Commits for commit messages and the PR title. Recheck the repository guidance at run time.

The pilot succeeds when the maintainer can judge the fix, evidence and remaining risk from the draft. Record how often they had to intervene. See the [roadmap](CODE_FACTORY.md#roadmap-in-implementation-order) for independent review, CI monitoring, public JSON output, the CLI skill and background execution.
