# One Piece Factory

Turn one GitHub issue into a verified draft pull request for human review.

The [three phases](CODE_FACTORY.md#three-phases) start with reliable delivery on explicit request. We’ll use controlled trials to learn which engineering skills improve the work, then consider opt-in ticket selection across projects. You decide what to merge.

**In development.** The CLI installs locally, validates commands, checks GitHub issue eligibility and prepares an isolated worktree with a run record. The restricted Codex runner and the factory-owned Git handoff exist as modules, but `one-piece run` does not launch the agent yet. After preparing the workspace, the run exits unsuccessfully and keeps it.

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

The CLI resolves the GitHub repository from the checkout using the installed, authenticated `gh` CLI. It reads the submitted issue, its native blocked-by dependencies and linked or closing PRs and PRs that mention the issue. Closed or missing issues, open blockers, incomplete or unreadable GitHub responses and active PRs (including drafts and ordinary cross-references) stop the request with actionable links. Closed dependencies and historical PRs allow eligibility. Checks follow pagination and do not modify the checkout. `GH_REPO` does not override the checkout repository. Caller proxy settings and platform-supported certificate settings are preserved. Failures report sanitized categories such as authentication, rate limiting, network errors and timeouts; raw subprocess diagnostics remain private.

For an eligible issue, the factory then prepares an isolated workspace:

- It checks the effective fetch URL after Git applies any `insteadOf` rules. Exactly one remote must match the GitHub host, owner and repository over HTTPS or SSH. It fetches the remote default branch into a factory-owned ref (`refs/one-piece/runs/<run-id>/base`) and records the exact commit. The checkout's branches, remote-tracking branches and `FETCH_HEAD` are left unchanged.
- It adds a detached linked worktree at that commit, even if the checkout is on another branch. Staged, unstaged and untracked files in the checkout are not touched. Repository hooks are disabled for these Git operations.
- It stores the run outside the checkout in `~/.one-piece` (override with an absolute `ONE_PIECE_HOME`). Keep the storage directories under that home free of symlinks. `runs/<run-id>/run.json` holds the run ID, repository and issue, base commit, workspace path, branch, state and last completed step; `runs/<run-id>/issue.json` holds the issue snapshot; worktrees live under `worktrees/`. Failure reasons are written by the factory; subprocess output is never stored.
- It claims the repository and issue atomically (`claims/<host>/<owner>/<repo>/<issue>.json`), so a repeat or simultaneous submission reports the existing run and workspace and starts nothing. If setup fails before a worktree exists, the claim is released and the failed record is kept.
- The worktree starts without a branch. An exclusive `runs/<run-id>/branch.lock` file prevents concurrent branch selections. The factory rejects invalid names and collisions with local or remote branches, including `a` versus `a/b`. If selection is interrupted, check the workspace HEAD and run record before removing a stale lock. Only remove it once the selecting process has stopped.

Until restart and cleanup arrive, remove a preserved run manually: `git worktree remove <workspace>`, `git update-ref -d refs/one-piece/runs/<run-id>/base`, then delete its `runs/<run-id>` directory and claim file.

The planned runner then gives the agent (Codex) the isolated worktree. The agent edits and tests the code. The factory creates the branch and commit, verifies the committed change independently and opens a draft PR. If work stalls, it reports why and preserves the work. You decide whether to merge.

[Restricted execution](docs/execution-policy.md) describes how that works now. Codex must be signed in with ChatGPT and runs under a native Seatbelt permission profile. The profile confines writes to the worktree and a private home and temporary directory. The agent can read an isolated copy of the base commit. The original checkout, shared Git directory, credentials and factory records stay private. Network access goes through a proxy that allows package registries, toolchain downloads and selected GitHub hosts. Harmless probes confirm these boundaries before the agent starts. The agent proposes a branch name, commit message and changed files. The factory checks them against the actual changes, creates the branch, stages only those files and runs the repository's hooks under the same restrictions. It then commits and records the branch and commit ID.

The factory will use strict TypeScript and Bun for execution, package management and tests. Each target repository keeps its own tools and conventions. No factory configuration is required in the target repository.

- [Factory and Agent responsibilities](RESPONSIBILITIES.html) compares the agreed design with earlier options. Open the file locally in a browser to try the CSV scenarios.
- [Milestone one](MILESTONE_1.md) covers the CLI, implementation plan, acceptance trials and `budget` pilot.
- [Design and roadmap](CODE_FACTORY.md) explains the architecture and later milestones.
- [Sandcastle compatibility](docs/sandcastle.md) records the local execution test and the decision for issue #5.
- [Restricted execution](docs/execution-policy.md) covers the permission profile, isolation probes, Codex session and Git handoff.
- [Design history](DESIGN_HISTORY.md) records decisions, alternatives and trade-offs.
- [Git workflow](docs/git-workflow.md) covers branch names, commits and pull requests.

## Development

```sh
bun run typecheck
bun test
```

Type checking and tests run independently. The tests exercise installed-style
symlinks outside a checkout, invalid input and environment-file isolation with a
harmless marker in a temporary Git checkout. Run exit codes are 0 for help/version,
2 for usage errors and 1 for eligibility rejection, existing work, workspace failure
or the unavailable agent.
Controlled GitHub responses exercise eligible and rejected CLI submissions and
verify every file in a dirty checkout, including Git metadata, is preserved.
Workspace tests use a local bare repository in place of GitHub and a dirty checkout on
another branch. They prove the worktree starts at the fetched remote commit, that
duplicate and simultaneous submissions create one workspace, that branch collisions
change nothing, and that the checkout survives setup and failure.
The supported run options are parsed now; their lifecycle behavior arrives with the runner.
Execution-policy, handoff and agent tests use the same fixture. On macOS with the Codex CLI
installed, they enforce the real Seatbelt profile. They show that agent-equivalent commands can
edit and test but cannot branch, stage, commit or push, and cannot read the checkout's files or
credentials. They also show that repository hooks launched by the factory are confined the same
way, and that a deliberately weakened policy stops the run. Elsewhere, these tests are skipped.
A scripted Codex executable covers authentication, arguments, environment, events and failures.
One opt-in test runs a real Codex session on your ChatGPT plan:

```sh
ONE_PIECE_LIVE_CODEX=1 bun test tests/live-codex.test.ts
```

The [disposable acceptance fixture](acceptance/README.md) provides a deterministic
ledger, seeded GitHub scenarios, and setup/reset instructions for milestone trials.
