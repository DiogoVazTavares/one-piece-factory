# Git workflow

`main` is the default branch and is protected. All changes reach it through a pull request.

## Setup

Enable the local hooks once per clone:

```sh
git config core.hooksPath .githooks
```

The hooks reject commits on `main`, badly named branches and non-conventional commit messages. CI runs the same checks, plus the PR title and ticket checks, in `scripts/check-conventions.sh`, so skipping the hooks only delays the failure.

## Tickets

A ticket is a GitHub issue. If there is one, its number goes in the branch name and the PR description references it. If there is none, the PR says so with the `no-ticket` label.

|                  | Branch                         | PR                                     |
| ---------------- | ------------------------------ | -------------------------------------- |
| With a ticket    | `<type>/<issue-number>-<slug>` | Body contains `Closes #<issue-number>` |
| Without a ticket | `<type>/<slug>`                | Labelled `no-ticket`                   |

`Fixes` and `Resolves` work like `Closes`. Use `Refs #<issue-number>` to link an issue without closing it. The number must match the branch. Fixes always need a ticket.

## Branches

- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- Slug: lowercase letters, digits and single hyphens.
- Examples: `feat/12-run-command`, `fix/42-null-worktree-path`, `docs/readme-typo`.

## Worktrees

Keep all worktrees in `.worktrees/` at the repository root. This directory is
ignored by Git so worktree contents are never committed to the parent repository.
Resolve these paths from the primary checkout, including when working inside a
linked worktree.

- With a ticket: `.worktrees/one-piece-<issue-number>/`.
- Without a ticket: `.worktrees/no-ticket/<slug>/`, using the branch's slug.
- If a ticket needs multiple simultaneous worktrees, put them under
  `.worktrees/one-piece-<issue-number>/<slug>/`.

Branch names and ticket requirements remain as described above. For example:

```sh
git worktree add .worktrees/one-piece-12 -b feat/12-run-command
git worktree add .worktrees/no-ticket/worktree-policy -b docs/worktree-policy
```

Run these commands from the primary checkout. Remove completed worktrees with
`git worktree remove <path>`.

## Commits

Follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/):

```text
<type>(<optional scope>)<optional !>: <description>

<optional body>

<optional footers, e.g. Refs #42 or BREAKING CHANGE: ...>
```

- Use the same types as branches. The scope names the area of code, e.g. `cli` or `worktree`.
- Keep the header within 72 characters.
- Mark breaking changes with `!` after the type or scope, or with a `BREAKING CHANGE:` footer.
- Examples: `feat(cli): add run command`, `fix(worktree): handle missing path`, `docs: fix readme typo`.

`fixup!` and `squash!` commits are allowed on branches; squash merging removes them.

## Pull requests

- The PR title must be a Conventional Commit header.
- PRs merge by squash only. The PR title and description become the single commit on `main`, so the ticket reference ends up in its footer:

  ```text
  feat(cli): add run command (#15)

  Adds the run command.

  Closes #12
  ```

- The branch is deleted after merging.

## Rules on `main`

A GitHub ruleset on `main` enforces:

- changes through pull requests only, with conversations resolved;
- the `conventions` check passing;
- linear history;
- no force pushes or deletion.
