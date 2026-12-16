# Git workflow

`main` is the default branch and is protected. All changes reach it through a pull request.

## Setup

Enable the local hooks once per clone:

```sh
git config core.hooksPath .githooks
```

The hooks reject commits on `main`, badly named branches and non-conventional commit messages. CI runs the same checks in `scripts/check-conventions.sh`, so skipping the hooks only delays the failure.

## Tickets

Every change states whether it has a ticket (a GitHub issue):

| | Branch | Commit and PR title |
|---|---|---|
| With a ticket | `<type>/<issue-number>-<slug>` | `<type>(#<issue-number>): <description>` |
| Without a ticket | `<type>/<slug>` | `<type>(no-ticket): <description>` |

The branch decides the scope: on `feat/42-run-command` every commit and the PR title must use `(#42)`; on `docs/readme-typo` they must use `(no-ticket)`. Fixes always need a ticket.

## Branches

- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- Slug: lowercase letters, digits and single hyphens.
- Examples: `feat/12-run-command`, `fix/42-null-worktree-path`, `docs/readme-typo`.

## Commits

Follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/), with the ticket as the scope:

```text
<type>(<#issue-number | no-ticket>)<optional !>: <description>

<optional body>

<optional footers, e.g. Closes #42 or BREAKING CHANGE: ...>
```

- Keep the header within 72 characters.
- Mark breaking changes with `!` after the scope, or with a `BREAKING CHANGE:` footer.
- Examples: `feat(#12): add run command`, `fix(#42): handle missing worktree path`, `docs(no-ticket): fix readme typo`.

`fixup!` and `squash!` commits are allowed on branches; squash merging removes them. Dependabot and Renovate branches need Conventional Commits but no ticket scope.

## Pull requests

- The PR title follows the same commit format and ticket rule.
- Reference the issue in the body, e.g. `Closes #42`.
- PRs merge by squash only: the branch's commits become one commit on `main`, titled with the PR title and the PR number, e.g. `feat(#12): add run command (#15)`. The branch is deleted after merging.

## Rules on `main`

A GitHub ruleset on `main` enforces:

- changes through pull requests only, with conversations resolved;
- the `conventions` check passing;
- linear history;
- no force pushes or deletion.
