# One Piece Factory

Turn one GitHub issue into a pull request for human review.

**Design stage.** The CLI is planned. Nothing is available to install yet.

## Proposed usage

Install once on your machine, then run from a local Git checkout to work on issue #42 in that repository. The command name is still open.

```sh
<command> run 42
```

The first milestone checks blockers, creates an isolated worktree, gives Codex the issue, verifies the change and opens a draft PR. If work stalls, the factory reports why and stops. You decide whether to merge.

See the [design decisions, architecture and roadmap](CODE_FACTORY.md) for the full plan.

Read the [design history](DESIGN_HISTORY.md) for the original vision, trade-offs and ideas deferred from the first milestone.
