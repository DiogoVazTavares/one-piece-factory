# One Piece Factory

Turn one GitHub issue into a verified draft pull request for human review.

The [three phases](CODE_FACTORY.md#three-phases) start with reliable delivery on explicit request. We’ll use controlled trials to learn which engineering skills improve the work, then consider opt-in ticket selection across projects. You decide what to merge.

**In development.** The CLI installs locally, validates commands and checks GitHub issue eligibility. The issue runner is not implemented yet; eligible requests report that result, then exit unsuccessfully without starting work.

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

The planned runner checks blockers and gives the agent (Codex) an isolated worktree. The agent edits and tests the code. The factory creates the branch and commit, verifies the committed change independently and opens a draft PR. If work stalls, it reports why and preserves the work. You decide whether to merge.

The factory will use strict TypeScript and Bun for execution, package management and tests. Each target repository keeps its own tools and conventions. No factory configuration is required in the target repository.

- [Factory and Agent responsibilities](RESPONSIBILITIES.html) compares the agreed design with earlier options. Open the file locally in a browser to try the CSV scenarios.
- [Milestone one](MILESTONE_1.md) covers the CLI, implementation plan, acceptance trials and `budget` pilot.
- [Design and roadmap](CODE_FACTORY.md) explains the architecture and later milestones.
- [Sandcastle compatibility](docs/sandcastle.md) records the local execution test and the decision for issue #5.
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
2 for usage errors and 1 for eligibility rejection or the unavailable runner.
Controlled GitHub responses exercise eligible and rejected CLI submissions and
verify every file in a dirty checkout, including Git metadata, is preserved.
The supported run options are parsed now; their lifecycle behavior arrives with the runner.

The [disposable acceptance fixture](acceptance/README.md) provides a deterministic
ledger, seeded GitHub scenarios, and setup/reset instructions for milestone trials.
