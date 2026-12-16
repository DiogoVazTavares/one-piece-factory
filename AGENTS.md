## Agent skills

### Issue tracker

Issues live in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout using `GLOSSARY.md` and `docs/adr/`.
See `docs/agents/domain.md`.

### Git workflow

Never commit to `main`. With a ticket, branch as `<type>/<issue-number>-<slug>` and title every
commit and the PR `<type>(#<issue-number>): ...`. Without one, use `<type>/<slug>` and
`<type>(no-ticket): ...`. Fixes always need a ticket. See `docs/git-workflow.md`.
