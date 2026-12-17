# One Piece Factory

Turn one GitHub issue into a pull request for human review.

**In development.** The CLI installs locally and validates commands. The issue runner is not implemented yet; valid run requests exit with a clear message and start no work.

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

The planned runner checks blockers and gives the agent (Codex) an isolated worktree. The agent edits and tests the code. The factory creates the branch and commit, verifies the committed change independently and opens a draft PR. If work stalls, it reports why and preserves the work. You decide whether to merge.

The factory will use strict TypeScript and Bun for execution, package management and tests. Each target repository keeps its own tools and conventions. No factory configuration is required in the target repository.

- [Factory and Agent responsibilities](RESPONSIBILITIES.html) compares the agreed design with earlier options. Open the file locally in a browser to try the CSV scenarios.
- [Milestone one](MILESTONE_1.md) covers the CLI, implementation plan, acceptance trials and `budget` pilot.
- [Design and roadmap](CODE_FACTORY.md) explains the architecture and later milestones.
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
2 for usage errors and currently 1 for the unavailable runner. The supported run
options are parsed now; their lifecycle behavior arrives with the runner.

The [disposable acceptance fixture](acceptance/README.md) provides a deterministic
ledger, seeded GitHub scenarios, and setup/reset instructions for milestone trials.
