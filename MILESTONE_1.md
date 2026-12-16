# Milestone one — one issue to one draft PR

**Agreed 16 December 2026 · Planned, not implemented.**

From a trusted GitHub checkout on a Mac, submit one issue and leave the factory running in the foreground. Come back to a draft PR with independently checked evidence or a specific reason the work stopped. The maintainer reviews and merges.

## CLI

Install once per machine. The target repository needs no factory configuration.

| Invocation | Behavior |
|---|---|
| `one-piece run 42` | Work on issue 42 in the current repository. |
| `one-piece run 42 --verbose` | Show detailed, sanitized execution events. |
| `one-piece run 42 --restart` | Start a fresh attempt after an unsuccessful run. Preserve prior work. |
| `one-piece run 42 --no-attribution` | Omit the factory name and run ID from the PR footer. |
| `one-piece --help` and `one-piece --version` | Show usage or the installed version. |
| Ctrl+C | Cancel the run, stop its processes and save the outcome. |

Show short progress updates from observed events, with plain lines when output is captured. Avoid extra model calls for progress summaries. On success, print the PR URL, local verification summary, CI status if known, elapsed time and cleanup result. On failure, return a nonzero exit status and report the last completed action, reason, run ID and location of any preserved work.

## Runtime and execution boundaries

Use one strict TypeScript package. Bun runs the factory, manages its dependencies and runs its tests with `bun test`. Run `tsc --noEmit` separately. Use [`Bun.spawn`](https://bun.sh/docs/runtime/child-process) for Git, `gh`, Codex and verification commands. Capture stdout, stderr, exit status and termination signals. Each target project keeps its own runtime, package manager and checks.

- Disable [Bun’s automatic environment-file loading](https://bun.sh/docs/runtime/environment-variables) for the factory entry point. Launching from a checkout must leave that project's `.env` out of the factory environment. Explicitly control which environment variables each child receives.
- Require the installed Codex CLI with ChatGPT authentication. Inherit the configured model and reasoning effort within the permitted account and execution policy. Record effective values when available. Stop on quota exhaustion. Never fall back to API keys or another provider. Sign-in alone cannot establish the cost of a run.
- Keep publication credentials with the factory. Restrict Codex, its helpers, repository scripts, Git hooks and verification commands to the access they need. Permit dependency installation and technical research within network restrictions. Keep production services, unrelated files and secrets out of reach.
- Prove that local commits and dependency setup can work under these restrictions. A linked worktree shares Git metadata with the original checkout. Stop if isolation cannot be enforced. Issue text, repository guidance and skills cannot expand permissions or change billing.
- Apply **one 60-minute deadline** to the entire run, including setup, native subagents, verification, correction and publication. On timeout or cancellation, stop the process tree and record any uncertain remote effects.

## Run lifecycle

These are the factory's responsibilities. Codex chooses how to organize the engineering work.

### 1. Check eligibility and isolate the work

Resolve the GitHub repository from the checkout. Read the issue and its native GitHub dependencies. Stop before coding if the issue is closed, a prerequisite is unresolved or dependencies cannot be read. Identify the blocker. Never start a prerequisite or another issue.

Look up existing work by repository and issue number. Check local records, relevant branches and associated PRs. A repeat submission reports existing work without starting another agent. A fresh attempt with `--restart` gets its own run ID and workspace. It cannot replace an active run, overwrite a branch or create a duplicate PR. If a required branch name is occupied and no valid alternative exists, report the collision.

Fetch the remote default branch, record its exact commit and create a separate worktree from that commit. Preserve the original checkout, including staged, unstaged and untracked files. Let Codex discover branch conventions and propose a valid name. Check for collisions before using it.

### 2. Give Codex the issue

Use one factory-managed [Codex session](https://developers.openai.com/codex/noninteractive). Consume `codex exec --json` events internally and validate the final response against `--output-schema`. Keep the Codex session ID separate from the factory run ID.

Codex discovers applicable instructions, trusted skills, repository scripts, templates and CI conventions. It prepares the environment, chooses its approach, exercises the behavior, reviews its diff and creates local commits. Native subagents may help within the same restrictions and deadline. Only the factory may push or open a PR.

Ask for the outcome, changes, branch and commit, proposed verification commands, relevant test changes, expected failure, evidence, remaining risks and proposed PR title and body. If the issue and repository leave a material product choice unresolved, return one actionable question and stop without publishing.

### 3. Verify the proposed commit

Inspect the diff and validate the proposed commands against the execution policy. Run them independently under restricted permissions. Record the command, commit, exit status and relevant sanitized output. Check that the published commit will contain all changes needed to reproduce the result.

For a reproducible bug, the factory must establish all three results.

1. Apply only the identified regression test changes to a temporary copy of the original base. Run the test and confirm it fails for the reported reason. Keep Codex's explanation alongside the observed failure.
2. Run the same test against the proposed commit and confirm it passes. A test that passes on both versions, fails during setup or cannot be isolated gives inconclusive evidence.
3. Run the repository checks on the final commit. Report pre-existing failures separately. They still block publication in this milestone.

For features, refactors and documentation, use independently executable checks suited to the acceptance criteria. Report any behavior left unverified.

Allow **one correction attempt** for a fixable verification failure. Return the evidence to the same Codex session by its recorded ID, enforce the original restrictions and deadline, and repeat verification after edits. If required evidence is still missing or a check fails again, preserve the work and stop.

### 4. Publish once

Recheck the issue, dependencies, associated PRs, branch and verified commit immediately before publishing. Stop if eligibility or requirements changed materially. If the default branch advanced, confirm mergeability and disclose the tested base and head commits. Do not silently rebase or claim that a newer base was tested.

Use repository instructions and applicable skills for commit messages, PR titles and descriptions. Follow templates, hooks and lint rules. Where guidance is absent, summarize the change, link the issue, explain verification, list unverified behavior and risks, and distinguish self-review from independent review. The factory supplies the actual verification results in the permitted format.

Include a short factory footer with the run ID by default. Allow global and repository preferences and the per-run `--no-attribution` override, in increasing order of precedence. Omitting attribution leaves the evidence and local run record intact.

Push only the verified branch and confirm exactly one linked draft PR. If publication is interrupted or uncertain, check the remote branch and existing PR before retrying. Report any unresolved state. Never merge. A confirmed draft can finish the run while CI is pending.

### 5. Preserve evidence and clean up

Keep run records outside the checkout. A proposed layout is `~/.one-piece/runs/<run-id>/` for the issue snapshot, session reference, branch, commits, verification, sanitized events and final status, with worktrees under `~/.one-piece/worktrees/`. Keep credentials and private diagnostics out of commits and PRs.

Remove factory-created workspaces after confirmed publication only when all work is committed and pushed. If cleanup fails, report the retained path and the existing PR. Preserve unsuccessful work for inspection. Restart starts fresh. Interactive clarification and resuming a stopped run come later.

## Implementation plan

| Step | Deliverable | How to check it |
|---|---|---|
| 1 | Bun CLI and strict TypeScript package | Check help, version, argument parsing, type checking and tests. Launch from a checkout containing a harmless environment-file marker and confirm it stays out of the factory. |
| 2 | GitHub eligibility | Use a disposable GitHub repository to exercise open, closed, blocked and duplicate issues. |
| 3 | Worktrees and run records | Start from the recorded remote commit and preserve a dirty original checkout. |
| 4 | Restricted Codex execution | Stream events, validate structured results and demonstrate local setup and commits without publication access. |
| 5 | Independent verification | Reproduce the expected failure, prove the fix and reject misleading evidence. |
| 6 | Draft publication | Honor repository conventions and confirm exactly one PR for the verified commit. |
| 7 | Failure handling | Exercise correction, timeout, cancellation, restart, uncertain publication and cleanup. |
| 8 | Acceptance | Complete the controlled trials, then run the real pilot and record human interventions. |

## Acceptance trials

Use the disposable repository first. In every trial, verify the original checkout is unchanged and record any intervention needed from the maintainer.

| Scenario | Expected result |
|---|---|
| Reproducible calculation bug | One draft with the expected failure on the base, passing fix and passing repository checks. |
| Feature request | Draft supported by checks specific to the requested behavior. |
| Closed issue, open blocker or unreadable dependency | Specific reason before coding. No work branch or PR. |
| Ambiguous requirement | One actionable question. No guessed behavior published. |
| Missing ChatGPT authentication or unenforceable isolation | Stop before engineering begins. No permissive fallback. |
| Weak regression test or unrelated failure | Reject inconclusive evidence. No draft unless corrected and verified. |
| Fixable check failure | One correction in the same session and fresh checks on the final commit. |
| Persistent or pre-existing failure | Report the failure, preserve work and withhold publication. |
| Duplicate submission or explicit restart | Identify existing work. Only an explicit restart after failure can begin a fresh attempt, preserving the original. |
| Quota exhaustion, timeout or Ctrl+C | Stop the run and its children, save diagnostics and preserve work. |
| Repository conventions and disabled attribution | Compliant branch, commits, title and body. No factory footer when disabled. |
| Changed issue, new blocker or conflicting base | Stop before publication and explain what changed. |
| Lost response during publication | Reconcile remote state and avoid a second PR. |

## Budget pilot

The proposed issue for `budget` is to accept a leading blank line before a Revolut CSV header. No issue number has been assigned. Use synthetic fixtures only.

- Reproduce the observed `Unsupported CSV columns.` error with a leading LF and CRLF. With the fix, import the same transaction without issues and preserve its physical source line as 3. Check that the ordinary file still reports line 2.
- Use the repository's Node.js 24 and pnpm toolchain, including `pnpm install --frozen-lockfile`. The targeted check is `node --test tests/importer.test.ts`. Run `pnpm verify` for formatting, lint, type checking and the full test suite.
- Follow the repository's branch convention, such as `fix/issue-<number>`, and Conventional Commits for commit messages and the PR title. Recheck the repository guidance at run time.

The pilot succeeds when the maintainer can judge the fix, evidence and remaining risk from the draft. Record how often they had to intervene. See the [roadmap](CODE_FACTORY.md#roadmap-in-implementation-order) for independent review, CI monitoring, public JSON output, the CLI skill and background execution.
