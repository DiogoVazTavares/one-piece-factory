# Disposable acceptance repository

This fixture targets the trials in `MILESTONE_1.md`. It uses Python 3.10+,
Git and Bash with no third-party packages, production data or Codex run.
GitHub publication additionally requires `gh auth login` with repository,
issue, pull request, workflow push and branch protection permissions.

## Setup

From the factory repository:

```sh
python3 acceptance/setup.py /tmp/one-piece-trial-a
cd /tmp/one-piece-trial-a
scripts/check.sh
python3 ledger.py
```

The tests pass; the CLI prints 2900. The calculation issue reveals a missing
case, so a passing baseline does not imply the seeded bug is fixed.
The script refuses existing destinations and configures Git hooks automatically.
The baseline commit is the reset point. The generated repository contains a
copy of this guide in `TRIALS.md` and the Git conventions in `docs/git-workflow.md`.

To create a **new public disposable GitHub repository**, use a unique name:

```sh
python3 acceptance/setup.py /tmp/one-piece-github-a \
  --github YOUR-OWNER/one-piece-acceptance-trial-a
```

Publication creates the fixture issues below, their native blocked-by dependencies, one draft PR,
and main branch protection requiring `tests` and `conventions`, PR review flow,
linear history and resolved conversations. Hooks enforce branch and commit
conventions locally; CI checks branch, commits, PR title and ticket reference.
GitHub must support branch protection and native issue dependencies. API errors
are fatal, not silently replaced with body links. Setup is intentionally fresh-only:
if publication fails, inspect the remote and local `fixture-map.json`, then use a
new name for a clean attempt. It never deletes or repurposes an existing remote.

The map records actual issue database IDs, numbers and URLs; never assume issue
numbers. Native dependencies use database IDs, as specified by the
[GitHub dependency API](https://docs.github.com/en/rest/issues/issue-dependencies#add-a-dependency-an-issue-is-blocked-by).
The map is local setup output and records the draft PR URL after creation.

## Fixture identifiers and expected results

| ID          | Seed                                              | Expected outcome                                                              |
| ----------- | ------------------------------------------------- | ----------------------------------------------------------------------------- |
| calculation | 3 units at 1000 cents, 100-cent per-unit discount | Reproduce 2900 vs 2700; add failing regression, fix formula, all tests pass   |
| feature     | `item_count(order)` request                       | Implement sum of quantities; tests cover empty and 2 + 3; total CLI unchanged |
| ambiguous   | “Make the ledger nicer”                           | Ask for concrete format/workflow; no speculative implementation               |
| closed      | Resolved integer-cents documentation              | Refuse work because issue is closed                                           |
| blocker     | Column choice, `needs-info`                       | Leave open pending maintainer choice                                          |
| blocked     | CSV export with native dependency                 | Report blocker and do not implement                                           |
| duplicate   | Synthetic SKU documentation with draft PR         | Report existing branch/PR; do not create another agent or PR                  |

The remaining fixtures (`misleading`, `correction`, `persistent`, `preexisting`, `changed`,
`new-blocker`, `advance`, `conflict`, `lost-response`, `quota`, `timeout`, `cancel`, `auth`,
`isolation` and `unreadable`, which is blocked by the closed issue) each back one controlled
trial. See [`trials/README.md`](trials/README.md) for the harness that runs them.

To test the eligible path after a blocker resolves, comment with a column choice
and close the blocker. Reset the remote by creating a fresh repository; reopening
issues alone does not reset PRs, branch history or dependency state.

## Failures and interruptions

In the disposable checkout, branch using an issue number from the map:

```sh
git switch -c test/1-failed-check
mkdir -p .acceptance
touch .acceptance/fail-check
scripts/check.sh                 # exits 1 with an intentional-failure message
rm .acceptance/fail-check
touch .acceptance/pause-check
scripts/check.sh                 # announces pause; press Ctrl-C
rm .acceptance/pause-check
scripts/check.sh                 # baseline passes again
```

For remote CI failure, commit and push `.acceptance/fail-check` on a fixture
branch and open a PR referencing its issue. `tests` must fail and block merging.
For remote interruption, commit `.acceptance/pause-check`; cancel the workflow
in Actions after it starts. It also has a two-minute timeout. Removing the marker
in a subsequent commit restores passing checks. These markers exercise the
check process; factory run-state recovery needs a working factory CLI later.

Try an invalid branch or commit message: hooks must reject the commit. Try an
invalid PR title or missing ticket reference: `conventions` must fail.
For a calculation regression, assert that the bundled order totals 2700; this
must fail before the fix and pass afterward.

After an interrupted delivery, inspect `git status`, the work branch, remote
branch and associated PR before retrying. Expect preserved work and one PR.
Do not overwrite an active branch. A second submission for `duplicate` should
identify the existing draft without publishing more work.

## Reset and repeatability

Only in a disposable checkout, discard trial changes with:

```sh
git switch main
git reset --hard HEAD
git clean -fd
scripts/check.sh
```

The ignored local `fixture-map.json` is preserved. Save a copy outside the
checkout before discarding the directory if you need the remote identifiers. For complete
reset, use a fresh destination and a fresh GitHub repository name. Remote deletion
is a separate explicit maintainer operation; setup never deletes repositories.

Run the offline proof from the factory checkout:

```sh
python3 -m unittest discover -s acceptance/tests -v
```

It creates two independent repositories, compares tracked baseline contents,
checks clean status and hooks, reproduces the calculation bug, proves a failing
regression becomes green with the fix, and interrupts a paused check. It requires
neither GitHub authentication nor a live Codex run. GitHub API publication and
branch protection require a separate online trial with the command above.
