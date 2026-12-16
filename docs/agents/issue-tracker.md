# Issue tracker

Issues and specs live in GitHub Issues for
DiogoVazTavares/one-piece-factory. Use the gh CLI.

- Confirm the repository with `gh repo view --json nameWithOwner`.
- Read tickets with `gh issue view <number> --json number,title,body,labels,comments`.
- List tickets with `gh issue list` and appropriate filters.
- Create tickets with `gh issue create --title "..." --body-file <path>`.
- Use GitHub sub-issues to group child tickets.
- Use native GitHub issue dependencies for blockers.
- Apply labels with `gh issue edit <number> --add-label <label>`.
- Explain resolutions in a comment before closing an issue.

Publishing to the issue tracker means creating a GitHub issue.
Fetching a relevant ticket means reading its issue and comments.

File issues only in this repository. Verify the destination before creation.

## Pull requests as a triage surface

PRs as a request surface enabled = no.
