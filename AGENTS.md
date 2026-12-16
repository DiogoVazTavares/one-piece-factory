## Agent skills

### Issue tracker

Issues live in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout using `GLOSSARY.md` and `docs/adr/`.
See `docs/agents/domain.md`.

### Git workflow

Never commit to `main`. Write Conventional Commits and give the PR a Conventional Commit title.
With a ticket, branch as `<type>/<issue-number>-<slug>` and put `Closes #<issue-number>` in the
PR body. Without one, branch as `<type>/<slug>` and add the `no-ticket` label. Fixes always need
a ticket. See `docs/git-workflow.md`.

Keep worktrees in the ignored `.worktrees/` directory at the repository root. Use
`one-piece-<issue-number>/` for ticket work and `no-ticket/<slug>/` without a ticket.
