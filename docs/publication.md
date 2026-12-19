# Publication

**Issue [#9](https://github.com/DiogoVazTavares/one-piece-factory/issues/9).**

Only the exact commit that passed [independent verification](verification.md) reaches GitHub, as one draft pull request linked to its issue. The factory pushes and opens the draft. The agent only suggests the title and description. The factory never merges, never rebases and never waits for CI.

## Before pushing

`publishCandidate` in `src/publish.ts` runs right after verification passes, within the run's 60-minute deadline.

1. **Confirm the commit.** The run's current verification must be `verified` for its recorded candidate, and the candidate branch must still point at that commit. A later commit has no evidence and is refused.
2. **Read the issue again.** The issue must still be open, and every dependency must be readable and closed. Its title, description, dependencies and comments must match what the agent was given. The issue comments and each resolved dependency’s discussion are saved in `runs/<run-id>/comments.json` when the brief is built. Any difference stops the run with a list of what changed, since the verified work may no longer match the requirements.
3. **Check the default branch.** The remote must still fetch from and push only to the issue's repository, and its default branch must be unchanged. The factory fetches the branch's current commit into `refs/one-piece/runs/<run-id>/latest`. If it moved, `git merge-tree` must merge the verified commit onto it without conflicts, with any custom merge driver replaced by one that fails. The draft and the output then name both commits and state that the checks ran against the recorded base only.
4. **Check existing work.** A closed or merged pull request for the branch stops the run. So does an open one at another commit, any other open pull request that references the issue, or a remote branch at another commit. Nothing is overwritten.

## Pushing and opening the draft

The push sends `<commit>:refs/heads/<branch>` with an empty `--force-with-lease`, so it succeeds only if the remote branch does not exist. Tags, submodules and hooks are left out. As with any push, Git records the branch as the checkout's remote-tracking ref.

After a correction the factory uses the revised handoff. The draft takes the agent's suggested title and description, which follow the repository's conventions and templates. The factory appends its own sections:

- **Independent verification** lists the tested base and candidate commits, the regression test on each version and every check with its observed result.
- **Not independently verified** covers behavior the checks do not exercise and the agent's own evidence and self-review. It also covers the newer default branch if one exists.
- **Risks reported by the agent**.
- **Review status** says only the agent reviewed the change and that CI is not part of the verification.

If the description lacks a closing reference such as `Closes #42`, the factory adds one so GitHub links the issue. GitHub's body limit is about 65,000 characters. The builder in `src/draft-body.ts` limits the risk summary to 10,000 characters, reserves space for the closing reference and shortens the description before checking for that reference. If the required evidence cannot fit, publication stops before the push.

### Attribution

By default the description ends with `Opened by One Piece Factory · run <run-id>`. Each later setting overrides the one before:

1. The default: on.
2. `"attribution"` in `config.json` in the factory home (`~/.one-piece` or `ONE_PIECE_HOME`).
3. `"repositories"` → `"<host>/<owner>/<name>"` → `"attribution"` in the same file.
4. `--no-attribution` for the run.

```json
{
  "attribution": false,
  "repositories": { "github.com/owner/name": { "attribution": true } }
}
```

Preferences live with the factory, so the target repository needs no configuration. An invalid file stops publication before anything is pushed. Omitting the footer leaves the evidence in the draft and the run record unchanged.

## Uncertain responses

The factory tracks both the push and the draft request. After a failure it checks GitHub up to three times, two seconds apart. A push can be retried once because the lease protects the branch. A draft request can be retried once following an explicit rejection. Empty listings alone cannot establish that creation failed. If the response was lost and the draft remains invisible, the factory records an uncertain remote effect and keeps the workspace. Check GitHub for the branch and draft before restarting.

If the run stops during either request, for example on Ctrl+C or at the deadline, the request is recorded as an uncertain remote effect. The failure reason names the pushed branch or the draft if they exist.

## Confirmation and cleanup

After opening the draft, the factory reads it by number, which is current even while listings lag, and confirms that no other open pull request uses the branch. It must be a draft, its head must be the verified commit and its base must be the default branch. GitHub must also report the issue in the pull request’s closing references. The factory checks up to three times to allow for indexing delays. If the link is missing or GitHub cannot confirm it, the run fails with the observed URL and keeps the workspace. On success the run becomes `published` with the branch, commit, pull request, tested and current base, attribution setting and time. The factory then reads all pages of check runs and commit statuses through `src/publication-github.ts` and reports `none`, `pending`, `passing`, `failing` or `unknown`. Incomplete or inconsistent page totals produce `unknown`.

The workspace is removed with `git worktree remove` only if its HEAD is the published commit and it has no tracked changes and no untracked files. Ignored files are discarded only when a `.gitignore` in the published commit excludes them, such as `__pycache__/` or `node_modules/` left by running the checks; the cleanup line names them. Cleanup checks each matching `.gitignore` against the published commit and keeps the workspace if its contents differ or the rule cannot be verified. A file ignored only by local rules (`.git/info/exclude` or a global excludes file) may be private, so it keeps the workspace. The factory's base ref goes with a removed workspace. Otherwise the path is reported with the reason and kept. The `latest` ref is always removed. The local branch, the issue claim and the run record stay, so a repeat submission reports the existing draft.
