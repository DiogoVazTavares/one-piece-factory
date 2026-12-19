# Controlled trials: 2026-12-18

Repository: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218 · Factory: mixed revisions (see each trial)

4 of 4 trials met every expectation.

**Live** trials ran the real CLI, Codex, GitHub and Seatbelt with no fault injected. **Simulated** trials injected the named fault; everything else stayed real.

| Trial              | Issue                                                                                     | Mode | Expected                                                                                            | Observed            | Exit | Elapsed | Checkout | Result |
| ------------------ | ----------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------- | ------------------- | ---- | ------- | -------- | ------ |
| calculation        | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/1) | live | One draft: expected failure on the base, passing fix and passing repository checks. Footer on.      | published           | 0    | 74 s    | intact   | pass   |
| calculation-repeat | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/1) | live | Reports the existing draft without starting an agent or opening another PR.                         | no run started      | 1    | 4 s     | intact   | pass   |
| feature            | [#2](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/2) | live | One draft supported by checks for the requested behavior; compliant conventions; no factory footer. | published           | 0    | 72 s    | intact   | pass   |
| ambiguous          | [#3](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/3) | live | One actionable question. Nothing committed or published.                                            | needs-clarification | 1    | 32 s    | intact   | pass   |

## Details

### calculation — pass

- Scenario: Reproducible calculation bug
- Factory commit: `0b937b924e3a259e72dc00542086c07ace401526` · Codex 0.178.0
- Command: `one-piece run 1` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One draft: expected failure on the base, passing fix and passing repository checks. Footer on.
- Interventions: none
- Run `20261218T230735Z-e8710569`: published after "removed the published workspace". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate fcbf34f42b5f371018bc967a24538fd4f25a506b. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":79127,"cachedInputTokens":61794,"outputTokens":1174}. Verification: attempt 1: verified. Correction: not used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/pull/24 (open, draft, head fix/1-apply-discount-per-unit@fcbf34f42b5f371018bc967a24538fd4f25a506b)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/pull/24 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — fcbf34f42b5f371018bc967a24538fd4f25a506b vs fcbf34f42b5f371018bc967a24538fd4f25a506b
  - ✓ branch follows <type>/<issue>-<slug> — fix/1-apply-discount-per-unit
  - ✓ title is a Conventional Commit header — fix(ledger): apply discount to every unit
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✓ removes the fully pushed workspace
  - ✓ regression reproduced on the base and passed on the fix — {"base":"reproduced","candidate":"passed"}
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### calculation-repeat — pass

- Scenario: Repeat submission after publication
- Factory commit: `0b937b924e3a259e72dc00542086c07ace401526` · Codex 0.178.0
- Command: `one-piece run 1` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Reports the existing draft without starting an agent or opening another PR.
- Interventions: none
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/pull/24 (open, draft, head fix/1-apply-discount-per-unit@fcbf34f42b5f371018bc967a24538fd4f25a506b)
  - ✓ exits with status 1 — exit 1
  - ✓ reports the existing draft
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ opens no pull request — 1 before, 1 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### feature — pass

- Scenario: Feature request with attribution disabled
- Factory commit: `4accb8861fa01b420a8bc111ef139921b96d4b29` · Codex 0.178.0
- Command: `one-piece run 2 --no-attribution --restart` (trial Codex home: `gpt-6.1-sol` at `low`)
- Expected: One draft supported by checks for the requested behavior; compliant conventions; no factory footer.
- Interventions: none
- Run `20261218T232109Z-72ccdfa3`: published after "removed the published workspace". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate bd8f536b94de5382d63e3f0ea6c504b7a5da6ea6. Agent: Codex 0.178.0, requested {"model":"gpt-6.1-sol","effort":"low"}, effective {"model":"gpt-6.1-sol","effort":"low"}, usage {"inputTokens":68209,"cachedInputTokens":48404,"outputTokens":940}. Verification: attempt 1: verified. Correction: not used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/pull/25 (open, draft, head feat/2-order-item-count@bd8f536b94de5382d63e3f0ea6c504b7a5da6ea6)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/pull/25 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — bd8f536b94de5382d63e3f0ea6c504b7a5da6ea6 vs bd8f536b94de5382d63e3f0ea6c504b7a5da6ea6
  - ✓ branch follows <type>/<issue>-<slug> — feat/2-order-item-count
  - ✓ title is a Conventional Commit header — feat: add order item count
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer is omitted (--no-attribution)
  - ✓ removes the fully pushed workspace
  - ✓ at least one acceptance check passed
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### ambiguous — pass

- Scenario: Ambiguous requirement
- Factory commit: `fb9292e91c09ab47775a547aca9a3a4204b35bec` · Codex 0.178.0
- Command: `one-piece run 3 --restart` (trial Codex home: `gpt-6.1-sol` at `low`)
- Expected: One actionable question. Nothing committed or published.
- Interventions: none
- Run `20261218T235021Z-7c0ea14d`: needs-clarification after "agent asked a question". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6.1-sol","effort":"low"}, effective {"model":"gpt-6.1-sol","effort":"low"}, usage {"inputTokens":66524,"cachedInputTokens":46033,"outputTokens":473}. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends needs-clarification — needs-clarification
  - ✓ reports one question
  - ✓ nothing was committed
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped
