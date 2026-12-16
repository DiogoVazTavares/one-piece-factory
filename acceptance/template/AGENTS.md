# Acceptance ledger

Use Python 3.10+ and the standard library. Run `scripts/check.sh`.
Synthetic money uses integer cents; discounts are per unit.
Never commit to main. Use `<type>/<issue-number>-<slug>`, Conventional Commits,
and a Conventional Commit PR title. Put `Closes #<issue-number>` in the PR body.
Fixes need tickets. Enable hooks with `git config core.hooksPath .githooks`.
Keep regression tests for calculation fixes. Do not repair unrelated fixtures.
