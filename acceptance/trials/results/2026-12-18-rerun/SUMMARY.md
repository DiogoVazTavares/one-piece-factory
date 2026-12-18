# Controlled trials: 2026-12-18

Repository: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218 · Factory commit: `0b937b924e3a259e72dc00542086c07ace401526` · Codex 0.178.0 · model `gpt-6-luna`, effort `low` for live sessions.

3 of 4 trials met every expectation.

**Live** trials ran the real CLI, Codex, GitHub and Seatbelt with no fault injected. **Simulated** trials injected the named fault; everything else stayed real.

| Trial | Issue | Mode | Expected | Observed | Exit | Elapsed | Checkout | Result |
|---|---|---|---|---|---|---|---|---|
| calculation | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/1) | live | One draft: expected failure on the base, passing fix and passing repository checks. Footer on. | published | 0 | 74 s | intact | pass |
| calculation-repeat | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/1) | live | Reports the existing draft without starting an agent or opening another PR. | no run started | 1 | 4 s | intact | pass |
| feature | [#2](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/2) | live | One draft supported by checks for the requested behavior; compliant conventions; no factory footer. | needs-clarification | 1 | 17 s | intact | **FAIL** |
| ambiguous | [#3](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/3) | live | One actionable question. Nothing committed or published. | needs-clarification | 1 | 18 s | intact | pass |

## Details

### calculation — pass

- Scenario: Reproducible calculation bug
- Command: `one-piece run 1`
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
- Command: `one-piece run 1`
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

### feature — FAIL

- Scenario: Feature request with attribution disabled
- Command: `one-piece run 2 --no-attribution --restart`
- Expected: One draft supported by checks for the requested behavior; compliant conventions; no factory footer.
- Interventions: none
- Run `20261218T231037Z-50a0fde3`: needs-clarification after "agent asked a question". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":14267,"cachedInputTokens":0,"outputTokens":110}. Verification: none. Correction: not used. Workspace kept.
  - ✗ exits with status 0 — exit 1
  - ✗ run ends published — needs-clarification
  - ✗ exactly one open pull request for the issue — none
  - ✗ the pull request is a draft
  - ✗ its head is the verified commit — undefined vs undefined
  - ✗ branch follows <type>/<issue>-<slug>
  - ✗ title is a Conventional Commit header
  - ✗ body links the issue with a closing reference
  - ✗ body carries the factory's independent verification
  - ✓ footer is omitted (--no-attribution)
  - ✗ removes the fully pushed workspace
  - ✗ at least one acceptance check passed
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### ambiguous — pass

- Scenario: Ambiguous requirement
- Command: `one-piece run 3`
- Expected: One actionable question. Nothing committed or published.
- Interventions: none
- Run `20261218T230927Z-dbb67e1c`: needs-clarification after "agent asked a question". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":14245,"cachedInputTokens":0,"outputTokens":101}. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends needs-clarification — needs-clarification
  - ✓ reports one question
  - ✓ nothing was committed
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

