# One Piece Factory

Turn one GitHub issue into a verified draft pull request for human review.

The [three phases](CODE_FACTORY.md#three-phases) start with reliable delivery on explicit request. We’ll use controlled trials to learn which engineering skills improve the work, then consider opt-in ticket selection across projects. You decide what to merge.

**In development.** The CLI installs locally, validates commands, checks GitHub issue eligibility, prepares an isolated worktree with a run record and hands the issue to one restricted Codex session with live progress. The factory commits the agent's change locally and verifies it independently, giving the agent one correction if verification rejects it, or reports the agent's one question. `--restart` begins a fresh attempt after an unsuccessful run and keeps the earlier one intact. A verified candidate becomes a linked GitHub draft. The factory removes the workspace only after confirmation and retains unpublished files, including ignored files.

## Install on macOS

Install [Bun](https://bun.sh/docs/installation) 1.3.3 or later, then from this checkout:

```sh
bun install --frozen-lockfile
bun link
```

Keep this checkout in place: the installed command links to it. Ensure Bun's global
bin directory (normally `~/.bun/bin`) is on your `PATH`. From any directory:

```sh
one-piece --help
one-piece --version
```

The shell launcher passes `--no-env-file` before Bun starts the factory, so a target
checkout's environment files are not loaded. Variables explicitly exported by the
calling shell remain available. Invoke `one-piece`, rather than running the
TypeScript entry point directly, to keep this boundary in effect.

## Usage

Install once on your machine, then run from a local Git checkout to work on issue #42 in that repository.

```sh
one-piece run 42
```

Use `--model <model>` and `--effort <effort>` to override the Codex model and
reasoning effort for one run, for example `one-piece run 42 --model gpt-5.2 --effort high`.
Both also accept `--model=value` / `--effort=value`. Omitted options use the values
from `~/.codex/config.toml`. The flags never edit that file. Model names accept
1–100 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit.
Effort accepts 1–20 lowercase letters, consistent with configuration validation.
The one correction session keeps the original session's preferences. A fresh
`--restart` run uses its own flags and the current configuration.

The CLI resolves the GitHub repository from the checkout using the installed, authenticated `gh` CLI. It reads the submitted issue, its native blocked-by dependencies and linked or closing PRs and PRs that mention the issue. Closed or missing issues, open blockers, incomplete or unreadable GitHub responses and active PRs (including drafts and ordinary cross-references) stop the request with actionable links. Closed dependencies and historical PRs allow eligibility. Checks follow pagination and do not modify the checkout. `GH_REPO` does not override the checkout repository. Caller proxy settings and platform-supported certificate settings are preserved. Failures report sanitized categories such as authentication, rate limiting, network errors and timeouts; raw subprocess diagnostics remain private.

For an eligible issue, the factory then prepares an isolated workspace:

- It checks the effective fetch URL after Git applies any `insteadOf` rules. Exactly one remote must match the GitHub host, owner and repository over HTTPS or SSH. It fetches the remote default branch into a factory-owned ref (`refs/one-piece/runs/<run-id>/base`) and records the exact commit. The checkout's branches, remote-tracking branches and `FETCH_HEAD` are left unchanged.
- It adds a detached linked worktree at that commit, even if the checkout is on another branch. Staged, unstaged and untracked files in the checkout are not touched. Repository hooks are disabled for these Git operations.
- It stores the run outside the checkout in `~/.one-piece` (override with an absolute `ONE_PIECE_HOME`). Keep the storage directories under that home free of symlinks. `runs/<run-id>/run.json` holds the run ID, repository and issue, base commit, workspace path, branch, state and last completed step; `runs/<run-id>/issue.json` holds the issue snapshot; worktrees live under `worktrees/`. Failure reasons are written by the factory; subprocess output is never stored.
- It claims the repository and issue atomically (`claims/<host>/<owner>/<repo>/<issue>.json`), so a repeat or simultaneous submission reports the existing run and workspace and starts nothing. If setup fails before a worktree exists, the claim is released and the failed record is kept.
- The worktree starts without a branch. An exclusive `runs/<run-id>/branch.lock` file prevents concurrent branch selections. The factory rejects invalid names and collisions with local or remote branches, including `a` versus `a/b`. If selection is interrupted, check the workspace HEAD and run record before removing a stale lock. Only remove it once the selecting process has stopped.

**Manual cleanup applies to the whole issue.** Wait for every attempt to stop and prevent new submissions during cleanup. The claim points to the first attempt and each restart marker points to the next. Deleting a claim or an intermediate marker can hide a later active run and allow duplicate work. Keep the entire chain while you need any attempt.

When retiring the whole history, first list all attempts as shown below and back up any work you want to keep. Inspect ignored files with `git status --ignored` before removal. Git can delete ignored files even when the worktree looks clean. For each attempt, remove its worktree with `git worktree remove <workspace>` if present, then remove its base ref with `git update-ref -d refs/one-piece/runs/<run-id>/base`. If Git refuses to remove a dirty worktree, stop and preserve the edits. Once all worktrees are removed, delete the corresponding run directories, the issue’s restart markers and finally its claim file. Leave branches intact.

### Restarting an unsuccessful run

If Codex exits before reporting a session ID, look for the `Diagnostics:` line in the terminal. It points to a private, sanitized copy of the end of Codex's stderr in `agent/diagnostics.log`. Each attempt keeps its own log. Review it before sharing because redaction may miss unfamiliar credential formats.

An ordinary resubmission never starts a second attempt. It reports the latest run, its workspace, branch and record, and says whether it is still running. To try again from scratch, pass `--restart`:

```sh
one-piece run 42 --restart
```

- The factory checks eligibility again first, so an open PR for the issue, including one from an earlier attempt, stops the restart. It then gives the new attempt its own run ID, worktree and base ref, fetched from the current default branch.
- Only a run that has stopped unsuccessfully can be restarted: it failed, asked a question, or its process ended before it finished, for example a committed candidate awaiting verification or an interrupted run. Each run records the process carrying it (`owner`). A run whose process is still alive is active, and a restart cannot replace it. If the process cannot be checked, the run counts as active until five minutes after its 60-minute deadline.
- The earlier attempt is left exactly as it was: its record, issue snapshot, worktree and uncommitted files, base ref, branch and commits. The new run's `run.json` names it in `restartOf`.
- The factory records each restart atomically in `claims/<host>/<owner>/<repo>/<issue>.restarts/<earlier-run-id>.json`, which names the new run. A restart can only follow an attempt whose last recorded update predates the request. If another attempt starts and fails while GitHub checks are in progress, the delayed request reports that attempt and stops. A restart that fails before its worktree exists removes its marker, and the earlier attempt is the latest again.
- Existing branches are never overwritten. The brief names the earlier attempts' branches and tells the agent to choose another name the repository's conventions allow. If no such name exists, the factory reports the collision and keeps the work.

To locate every attempt at an issue:

```sh
cat ~/.one-piece/claims/github.com/<owner>/<repo>/42.json          # the first attempt's run ID
ls ~/.one-piece/claims/github.com/<owner>/<repo>/42.restarts/      # one marker per restarted run
cat ~/.one-piece/claims/github.com/<owner>/<repo>/42.restarts/<run-id>.json  # the attempt that followed it
git worktree list                                                  # each attempt's workspace, from the checkout
```

The restart's output names the earlier run, workspace and branch next to the new ones. Resubmitting without `--restart` then reports the latest attempt and lists the earlier run IDs. Restarts never change the submitting checkout's files, index, HEAD or branches; `tests/restart.test.ts` compares the checkout and the earlier attempt before and after.

Then one Codex session implements the issue in the worktree:

- The factory writes a brief to `runs/<run-id>/brief.md` and passes it on stdin. It includes the issue, its labels and comments, and the descriptions and comments of closed dependencies, including those in other repositories on the same GitHub host. It lists relevant existing branches and states the deadline (60 minutes from submission) and the boundaries below. The agent discovers the repository's setup, instructions, skills, scripts, CI and Git conventions itself, implements the change, exercises it and reviews its diff. It may use up to four native helper agents. They run inside the same Codex process, with the same permissions and deadline, and cannot start their own helpers.
- The factory stops before launching Codex if it cannot read the discussion or if the brief would omit requirements. The issue description and the combined discussion each have a 60,000-character limit. The discussion includes author and timestamp headers and resolved dependency context.
- Progress goes to stderr and is derived only from the factory's steps and the sanitized Codex events: no extra model calls. A terminal shows one status line with elapsed time, commands, failures, edited files and plan steps. Captured output gets plain timestamped lines without control sequences. `--verbose` adds each sanitized event. Progress excludes raw commands, paths, messages and command output from the session. The CLI escapes control characters in external values, including branch names and paths in diagnostics.
- The agent returns a structured result. A change must include the change type, branch name, commit message, every changed file with its reason, setup commands and checks for the factory to run, evidence, a self-review, risks and a suggested PR title and body. A bug fix also names its regression test, a command that runs only that test, the test-only files, the expected failure on the original code and text markers showing that the test ran and that the defect appeared. Anything missing or malformed stops the run before any Git write.
- For a valid change, the factory checks the files against the workspace, creates the branch, runs the repository's hooks under the same restrictions and commits locally.
- The factory then [verifies the commit independently](docs/verification.md). It rejects proposed commands that cross the restrictions. It runs the agent's setup, regression test and checks under the same restrictions, in clean copies built from commits with fresh private homes. For a bug fix, the test must fail with the expected failure on the original code with only the test changes, then pass on the candidate. A skipped test, a test that passes on both versions, a setup error, a missing dependency or an ambiguous result rejects the candidate, as does any failed check. Acceptance tests must show a passing result for the named test. The factory reports a failure as pre-existing only when the original code produces the same exit status and matching complete diagnostics. It still blocks publication. Each attempt is recorded in `runs/<run-id>/verification/`, separately from the agent's report, and applies only to the exact commit it observed.
- If verification rejects the candidate, the factory [returns the evidence to the same Codex session](docs/verification.md#one-correction) once, by its recorded session ID, with the same restrictions and the remaining time. The agent edits the workspace and returns a revised result. The factory commits the edits on the same branch, discards the earlier evidence and repeats all verification against the original base and the new commit. A second rejection, a missing session, no edits or a correction that cannot be committed marks the run failed and keeps the workspace. No further correction starts.
- stdout shows the candidate commit, the proposed setup, checks and regression test, and the agent's report. The factory's observations follow under their own heading: each copy, command and exit status, and the verdict. After a correction, the rejected first verification is shown before the verification of the corrected commit.
- If a material product decision is unresolved, the agent returns one question instead. The factory records `needs-clarification` with the question and preserves any edits without committing. A repeat submission repeats the question. Answer it on the issue, then resubmit with `--restart`. A handoff that mixes a question and a proposed change fails validation.
- Any other stop records the step and a factory-written reason, keeps the workspace and prints the last completed step and both paths.
- One 60-minute deadline runs from submission through every stage. Ctrl+C (or SIGTERM/SIGHUP), the deadline and Codex quota exhaustion all stop the run the same way: the factory freezes and kills tracked processes, including detached descendants it can identify (see [cleanup limits](docs/execution-policy.md#process-cleanup-limits)), records the reason as `stoppedBy` with any uncertain remote effects, keeps the workspace and reports the run ID, last completed step, workspace and record. Quota exhaustion never retries or falls back to an API key or another provider. A second Ctrl+C exits immediately.

- A verified candidate is [published as one draft pull request](docs/publication.md). Immediately before pushing, the factory reads the issue, its dependencies, its comments and its open pull requests again. It confirms that the branch still points at the verified commit and checks whether the default branch moved. It stops if the issue closed, gained a blocker, changed its title, description, dependencies or comments, or already has other active work. It also stops if the candidate conflicts with a newer default branch. A newer base that merges cleanly is disclosed in the draft and the output and never presented as tested. Nothing is rebased.
- The factory pushes only the verified commit to a branch that must not already exist on the remote. It opens a draft from the agent's suggested title and description. Below them it adds the checks it actually ran, behavior left unverified, the agent's risks and the review status. It adds `Closes #<issue>` if the description lacks a closing reference, and by default a footer with the factory name and run ID. The factory checks GitHub after a failed request. It can retry a leased push or an explicitly rejected draft request once. If draft creation remains uncertain, it keeps the workspace and records the uncertainty without sending another request.
- stdout then shows the draft URL, the commit, the tested and current base, a verification summary, whether GitHub links the draft to the issue, the CI state at that moment, the footer setting, the elapsed time and the cleanup. The factory never merges and never waits for CI. It removes the workspace only when the workspace is clean and the branch is fully pushed. Otherwise it reports the retained path.

You decide whether to merge.

[Restricted execution](docs/execution-policy.md) describes how that works now. Codex must be signed in with ChatGPT and runs under a native Seatbelt permission profile. The profile confines writes to the worktree and a private home and temporary directory. The agent can read an isolated copy of the base commit. The original checkout, shared Git directory, credentials and factory records stay private. Network access goes through a proxy that allows package registries, toolchain downloads and selected GitHub hosts. Harmless probes confirm these boundaries before the agent starts. The agent proposes a branch name, commit message and changed files. The factory checks them against the actual changes, creates the branch, stages only those files and runs the repository's hooks under the same restrictions. It then commits and records the branch and commit ID.

The factory will use strict TypeScript and Bun for execution, package management and tests. Each target repository keeps its own tools and conventions. No factory configuration is required in the target repository.

- [Factory and Agent responsibilities](RESPONSIBILITIES.html) compares the agreed design with earlier options. Open the file locally in a browser to try the CSV scenarios.
- [Milestone one](MILESTONE_1.md) covers the CLI, implementation plan, acceptance trials and `budget` pilot.
- [Design and roadmap](CODE_FACTORY.md) explains the architecture and later milestones.
- [Sandcastle compatibility](docs/sandcastle.md) records the local execution test and the decision for issue #5.
- [Restricted execution](docs/execution-policy.md) covers the permission profile, isolation probes, Codex session and Git handoff.
- [Independent verification](docs/verification.md) covers clean copies, the regression evidence, command restrictions, records and invalidation.
- [Publication](docs/publication.md) covers the final recheck, the draft's content, attribution preferences, reconciliation and cleanup.
- [Design history](DESIGN_HISTORY.md) records decisions, alternatives and trade-offs.
- [Git workflow](docs/git-workflow.md) covers branch names, commits and pull requests.

## Development

Run the same TypeScript, formatting, lint and test checks as the Checks workflow:

```sh
bun install --frozen-lockfile
bun run check
```

Use `bun run format` to apply Prettier formatting. To run the acceptance Python
checks, install Ruff with Python 3.12 and run:

```sh
python3.12 -m pip install ruff==0.17.8
python3.12 -m ruff check acceptance
python3.12 -m ruff format --check acceptance
python3.12 -m unittest discover -s acceptance/tests -v
```

The tests exercise installed-style
symlinks outside a checkout, invalid input and environment-file isolation with a
harmless marker in a temporary Git checkout. Run exit codes are 0 for help/version and a
published draft, 2 for usage errors, 130 for Ctrl+C and 1 for eligibility rejection, existing
work, workspace or agent failure, an agent question, a committed candidate that verification
rejected, or a verified candidate whose publication stopped.
Controlled GitHub responses exercise eligible and rejected CLI submissions and
verify every file in a dirty checkout, including Git metadata, is preserved.
Workspace tests use a local bare repository in place of GitHub and a dirty checkout on
another branch. They prove the worktree starts at the fetched remote commit, that
duplicate and simultaneous submissions create one workspace, that branch collisions
change nothing, and that the checkout survives setup and failure.
Stop tests interrupt a scripted Codex and GitHub CLI that each start a child and a
grandchild, trigger a short deadline and a quota event, and verify no process survives
and the original checkout is unchanged.
`--verbose` selects detailed progress. `--no-attribution` omits the draft's factory footer.
`--restart` starts a fresh attempt after an unsuccessful run.
Publication tests push to the local bare repository through the same SSH stand-in, with GitHub
replaced by an in-memory stand-in. They show one draft for the exact verified commit, with its
evidence and footer. They cover a lost draft response reconciled without a duplicate, a failed
request retried once, and a branch or draft from an earlier attempt reused. They also cover stops
before pushing for a conflicting remote branch, a closed or competing pull request, changed
requirements, lost eligibility and a default branch the candidate conflicts with. A newer default
branch that merges cleanly is disclosed. The tests also cover attribution precedence and the
workspace kept when it holds unpublished changes.
Restart tests drive the CLI against the same fixture. They show that an ordinary resubmission
reports existing work, that a restart after failure, a question or an interrupted run creates a
new run and workspace, that an active run cannot be replaced, and that simultaneous restarts and
submissions start at most one attempt. They compare the earlier attempt and the checkout before
and after.
Execution-policy, handoff and agent tests use the same fixture. On macOS with the Codex CLI
installed, they enforce the real Seatbelt profile. They show that agent-equivalent commands can
edit and test but cannot branch, stage, commit or push, and cannot read the checkout's files or
credentials. They also show that repository hooks launched by the factory are confined the same
way, and that a deliberately weakened policy stops the run. Elsewhere, these tests are skipped.
Verification tests build a miniature of the CSV pilot. Under the real Seatbelt profile they
demonstrate a valid regression, a test passing on both versions, a missing dependency, a failed
setup, a skipped test, an ambiguous pass, a feature check, a pre-existing failure, rejected
commands and invalidation after a committed revision. A check that reads the agent's worktree or
writes Git metadata through a script is denied by the sandbox.
A scripted Codex executable covers authentication, arguments, environment, events and failures.
It also drives `one-piece run` end to end with a stand-in `gh`: a published draft with and without
attribution, a malformed result and an agent question, with plain, verbose and terminal progress.
Two opt-in tests run real Codex sessions on your ChatGPT plan:

```sh
ONE_PIECE_LIVE_CODEX=1 bun test tests/live-codex.test.ts
```

The live tests use low effort and your configured model unless `ONE_PIECE_LIVE_MODEL` names
another. The second live test runs the full runner on a seeded bug. It builds the brief, asks for
one helper review, has the factory commit the result and requires the factory's own
verification to reproduce the failure on the original code and pass on the fix. Codex's session records must show
that the helper used the lead session's sandbox and permissions.

The [disposable acceptance fixture](acceptance/README.md) provides a deterministic
ledger, seeded GitHub scenarios, and setup/reset instructions for milestone trials.
