# One Piece Factory

Turn one GitHub issue into a pull request for human review.

**Design stage.** The first milestone is specified. The CLI is not available to install yet.

## Proposed usage

Install once on your machine, then run from a local Git checkout to work on issue #42 in that repository.

```sh
one-piece run 42
```

The factory checks blockers, creates an isolated Git worktree and gives Codex the issue. It independently runs the checks before opening a draft PR. If work stalls, it reports why and preserves the work. You decide whether to merge.

The factory will use strict TypeScript and Bun for execution, package management and tests. Each target repository keeps its own tools and conventions. No factory configuration is required in the target repository.

- [Milestone one](MILESTONE_1.md) covers the CLI, implementation plan, acceptance trials and `budget` pilot.
- [Design and roadmap](CODE_FACTORY.md) explains the architecture and later milestones.
- [Design history](DESIGN_HISTORY.md) records decisions, alternatives and trade-offs.
- [Git workflow](docs/git-workflow.md) covers branch names, commits and pull requests.
