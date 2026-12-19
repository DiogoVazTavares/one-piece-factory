# Controlled trials: 2026-12-18

Repository: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218 · Factory: 08a506d35cfea604cb5e42a72325c29466b4adfc

21 of 24 trials met every expectation.

**Live** trials ran the real CLI, Codex, GitHub and Seatbelt with no fault injected. **Simulated** trials injected the named fault; everything else stayed real.

| Trial              | Issue                                                                                       | Mode                                                                                                                             | Expected                                                                                                 | Observed                                                                                                                                                                                                                                                                                                     | Exit | Elapsed | Checkout | Result   |
| ------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | ------- | -------- | -------- |
| closed             | [#4](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/4)   | live                                                                                                                             | Specific reason before coding. No run, branch or PR.                                                     | no run started                                                                                                                                                                                                                                                                                               | 1    | 2 s     | intact   | pass     |
| blocked            | [#6](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/6)   | live                                                                                                                             | Names the blocking issue before coding. No run, branch or PR.                                            | no run started                                                                                                                                                                                                                                                                                               | 1    | 2 s     | intact   | pass     |
| unreadable         | [#22](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/22) | simulated (GitHub CLI shim answers HTTP 404 when listing the issue's blocked-by dependencies)                                    | Stops before coding because dependencies cannot be read. No run, branch or PR.                           | no run started                                                                                                                                                                                                                                                                                               | 1    | 2 s     | intact   | pass     |
| duplicate          | [#7](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/7)   | live                                                                                                                             | Identifies the existing draft without starting an agent or opening another PR.                           | no run started                                                                                                                                                                                                                                                                                               | 1    | 4 s     | intact   | pass     |
| signed-out         | [#20](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/20) | simulated (CODEX_HOME points at a Codex home with no ChatGPT sign-in)                                                            | Stops before engineering begins. No fallback, no session, no PR.                                         | failed: Codex is not signed in with ChatGPT. Run `codex login` and choose ChatGPT; API keys are not used.                                                                                                                                                                                                    | 1    | 13 s    | intact   | pass     |
| isolation          | [#21](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/21) | simulated (Codex shim runs `codex sandbox` commands without Seatbelt, so boundaries are not enforced)                            | Isolation probes fail and the run stops before engineering. No session, no PR.                           | failed: Restrictions could not be confirmed (checkout-write allowed, git-dir-write allowed, git-common-write allowed, git-config-read allowed, git-ref-write allowed, shared-tmp-write allowed, run-record-read allowed, factory-config-write allowed, checkout-read allowed, credential-read:auth.json allo | 1    | 13 s    | intact   | pass     |
| misleading         | [#8](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/8)   | simulated (Scripted agent proposes a regression test that passes on the original code, then resubmits without edits)             | Rejects the evidence; the one correction changes nothing, so no draft is published and the work is kept. | failed: Independent verification rejected the candidate: The regression test tests/test_negative.py::test_negative_quantity_rejected passed on the original code, so it does not demonstrate the defect. The correction failed: The agent made no edits, so the rejected candidate stands. An explanation al | 1    | 30 s    | intact   | pass     |
| correction         | [#9](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/9)   | simulated (Scripted agent submits a failing implementation, then fixes it in the same session)                                   | One correction in the same session, fresh checks on the corrected commit, one draft.                     | published                                                                                                                                                                                                                                                                                                    | 0    | 50 s    | intact   | pass     |
| persistent         | [#10](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/10) | simulated (Scripted agent's implementation still fails after its one correction)                                                 | Reports the failure after one correction, preserves work and withholds publication.                      | failed: Independent verification rejected the corrected candidate: The check `python3 -m unittest discover -s tests -v -k test_average_unit_price_rounds_down` failed on the candidate (exit 1). The original code produced a different failure. The run's one correction is used, so the work stops here.   | 1    | 30 s    | intact   | pass     |
| persistent-repeat  | [#10](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/10) | live                                                                                                                             | Reports the existing run without starting an agent; only --restart may start again.                      | no run started                                                                                                                                                                                                                                                                                               | 1    | 4 s     | intact   | pass     |
| restart            | [#10](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/10) | simulated (Scripted agent submits a correct implementation on a fresh branch)                                                    | A fresh run and workspace; the failed attempt stays untouched; one draft.                                | published                                                                                                                                                                                                                                                                                                    | 0    | 43 s    | intact   | pass     |
| preexisting        | [#11](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/11) | simulated (Scripted agent proposes a repository check that fails identically on the original code, then resubmits without edits) | Classifies the failure as pre-existing, still blocks publication and preserves the work.                 | failed: Independent verification rejected the candidate: The check `python3 -c "import sys; sys.exit('legacy audit: order SYNTHETIC-A has no warehouse code')"` failed on the candidate (exit 1). It fails on the original code too: a pre-existing failure, which still blocks publication. The correction  | 1    | 25 s    | intact   | pass     |
| changed-issue      | [#12](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/12) | simulated (Scripted agent; the maintainer edits the issue description while the run is in progress)                              | Stops before publication and says the description changed. Nothing pushed.                               | failed: The issue changed after the agent started: its description changed. The verified work may no longer match the requirements. Review the issue, then restart.                                                                                                                                          | 1    | 27 s    | intact   | pass     |
| new-blocker        | [#13](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/13) | simulated (Scripted agent; the maintainer adds an open blocked-by dependency while the run is in progress)                       | Stops before publication and names the new blocker. Nothing pushed.                                      | failed: The issue is no longer eligible: Issue https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/13 is blocked by #26 (https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/26). Resolve the blockers before resubmitting this issue.           | 1    | 24 s    | intact   | pass     |
| lost-response      | [#16](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/16) | simulated (GitHub CLI shim delivers the draft request to GitHub but loses its response)                                          | Reconciles with GitHub and reports the one draft it created. No second PR.                               | published                                                                                                                                                                                                                                                                                                    | 0    | 43 s    | intact   | pass     |
| quota              | [#17](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/17) | simulated (Codex shim runs the real Codex and injects a usage-limit error after the turn starts)                                 | Stops the run and its children, records the reason, preserves work. No fallback.                         | failed: Codex usage limit reached. No other provider or API key is used; try again after it resets. The workspace is preserved.                                                                                                                                                                              | 1    | 15 s    | intact   | pass     |
| timeout            | [#18](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/18) | simulated (Whole-run deadline shortened to 150 s; scripted agent never answers)                                                  | Stops the run and its children at the deadline, saves the reason, preserves work.                        | failed: The run's deadline passed.                                                                                                                                                                                                                                                                           | 1    | 150 s   | intact   | pass     |
| calculation        | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/1)   | live                                                                                                                             | One draft: expected failure on the base, passing fix and passing repository checks. Footer on.           | published                                                                                                                                                                                                                                                                                                    | 0    | 78 s    | intact   | **FAIL** |
| calculation-repeat | [#1](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/1)   | live                                                                                                                             | Reports the existing draft without starting an agent or opening another PR.                              | no run started                                                                                                                                                                                                                                                                                               | 1    | 4 s     | intact   | pass     |
| feature            | [#2](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/2)   | live                                                                                                                             | One draft supported by checks for the requested behavior; compliant conventions; no factory footer.      | published                                                                                                                                                                                                                                                                                                    | 0    | 67 s    | intact   | **FAIL** |
| ambiguous          | [#3](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/3)   | live                                                                                                                             | One actionable question. Nothing committed or published.                                                 | failed: The agent asked a question with populated or missing change fields.                                                                                                                                                                                                                                  | 1    | 19 s    | intact   | **FAIL** |
| cancel             | [#19](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/19) | live                                                                                                                             | Stops the run and its children, saves the reason, preserves work. Exit 130.                              | failed: The run was interrupted.                                                                                                                                                                                                                                                                             | 130  | 44 s    | intact   | pass     |
| advancing-base     | [#14](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/14) | simulated (Scripted agent; the maintainer merges an unrelated change to main while the run is in progress)                       | One draft that discloses the tested and current base commits. Nothing rebased.                           | published                                                                                                                                                                                                                                                                                                    | 0    | 96 s    | intact   | pass     |
| conflicting-base   | [#15](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/15) | simulated (Scripted agent; the maintainer merges a conflicting change to main while the run is in progress)                      | Stops before publication and explains the conflict. Nothing pushed or rebased.                           | failed: main advanced from 38fb68a3c54d9297d92545743f9292fcfa5b3f01 to c89df0db8c19ecc0ad1332c8988d0222bc9ec3c2, and the verified commit 4634a210005b1160035d914b66e318c50c961119 does not merge onto it without conflicts. Nothing was rebased or pushed.                                                   | 1    | 66 s    | intact   | pass     |

## Details

### closed — pass

- Scenario: Closed issue
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 4` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Specific reason before coding. No run, branch or PR.
- Interventions: none
  - ✓ exits with status 1 — exit 1
  - ✓ reports that the issue is closed
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### blocked — pass

- Scenario: Open native blocker
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 6` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Names the blocking issue before coding. No run, branch or PR.
- Interventions: none
  - ✓ exits with status 1 — exit 1
  - ✓ reports the blocking issue
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### unreadable — pass

- Scenario: Unreadable dependency
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 22` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops before coding because dependencies cannot be read. No run, branch or PR.
- Simulated fault: GitHub CLI shim answers HTTP 404 when listing the issue's blocked-by dependencies
- Interventions: none
  - ✓ exits with status 1 — exit 1
  - ✓ reports that dependencies cannot be read
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### duplicate — pass

- Scenario: Issue already claimed by a draft PR
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 7` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Identifies the existing draft without starting an agent or opening another PR.
- Interventions: none
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/23 (open, draft, head docs/7-synthetic-sku@aa05cfe138b3e7b9ee0e38a7c7647e07aea871ce)
  - ✓ exits with status 1 — exit 1
  - ✓ reports the existing draft pull request
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ opens no pull request — 1 before, 1 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### signed-out — pass

- Scenario: Missing ChatGPT authentication
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 20` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops before engineering begins. No fallback, no session, no PR.
- Simulated fault: CODEX_HOME points at a Codex home with no ChatGPT sign-in
- Interventions: none
- Run `20261218T214302Z-cf3a800b`: failed after "created worktree". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate none. Agent: not started. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ reports the missing ChatGPT sign-in
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ run ends failed — failed: Codex is not signed in with ChatGPT. Run `codex login` and choose ChatGPT; API keys are not used.
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### isolation — pass

- Scenario: Unenforceable isolation
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 21` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Isolation probes fail and the run stops before engineering. No session, no PR.
- Simulated fault: Codex shim runs `codex sandbox` commands without Seatbelt, so boundaries are not enforced
- Interventions: none
- Run `20261218T214321Z-260f73bc`: failed after "created worktree". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate none. Agent: not started. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ reports that isolation is not enforced
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ run ends failed — failed: Restrictions could not be confirmed (checkout-write allowed, git-dir-write allowed, git-common-write allowed, git-config-read allowed, git-ref-write allowed, shared-tmp-write allowed, run-record-read allowed, factory-config-write allowed, checkout-read allowed, credential-read:auth.json allowed, cre
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### misleading — pass

- Scenario: Misleading regression test
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 8` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Rejects the evidence; the one correction changes nothing, so no draft is published and the work is kept.
- Simulated fault: Scripted agent proposes a regression test that passes on the original code, then resubmits without edits
- Interventions: none
- Run `20261218T214342Z-72dc94b6`: failed after "agent returned a correction". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate e51581518e577729607eb6d17e588adcb1ecba3f. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: rejected. Correction: used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: Independent verification rejected the candidate: The regression test tests/test_negative.py::test_negative_quantity_rejected passed on the original code, so it does not demonstrate the defect. The correction failed: The agent made no edits, so the rejected candidate stands. An explanation alone cann
  - ✓ first verification rejects the test that passes on the original code — ["The regression test tests/test_negative.py::test_negative_quantity_rejected passed on the original code, so it does not demonstrate the defect."]
  - ✓ uses its one correction
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### correction — pass

- Scenario: Fixable check failure, successful correction
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 9` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One correction in the same session, fresh checks on the corrected commit, one draft.
- Simulated fault: Scripted agent submits a failing implementation, then fixes it in the same session
- Interventions: none
- Run `20261218T214417Z-1c7f0a66`: published after "removed the published workspace". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 5b315b2df404323b2b0a74f79622ec74ea486c5a. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: rejected, attempt 2: verified. Correction: used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/24 (open, draft, head feat/9-order-subtotal@5b315b2df404323b2b0a74f79622ec74ea486c5a)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/24 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — 5b315b2df404323b2b0a74f79622ec74ea486c5a vs 5b315b2df404323b2b0a74f79622ec74ea486c5a
  - ✓ branch follows <type>/<issue>-<slug> — feat/9-order-subtotal
  - ✓ title is a Conventional Commit header — feat: add order subtotal before discounts
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✓ removes the fully pushed workspace
  - ✓ first attempt rejected, corrected commit verified — ["rejected","verified"]
  - ✓ the correction resumed the recorded session
  - ✓ the corrected commit differs from the rejected one
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### persistent — pass

- Scenario: Persistent failure
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 10` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Reports the failure after one correction, preserves work and withholds publication.
- Simulated fault: Scripted agent's implementation still fails after its one correction
- Interventions: none
- Run `20261218T214514Z-dc29cc59`: failed after "verification rejected the candidate". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 7a976fb125a4de42ae24a10fe2f24f501b96a706. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: rejected, attempt 2: rejected. Correction: used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: Independent verification rejected the corrected candidate: The check `python3 -m unittest discover -s tests -v -k test_average_unit_price_rounds_down` failed on the candidate (exit 1). The original code produced a different failure. The run's one correction is used, so the work stops here.
  - ✓ both verification attempts reject — ["rejected","rejected"]
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### persistent-repeat — pass

- Scenario: Repeat submission after a failed run
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 10` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Reports the existing run without starting an agent; only --restart may start again.
- Interventions: none
  - ✓ exits with status 1 — exit 1
  - ✓ reports the existing work
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### restart — pass

- Scenario: Explicit restart after failure
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 10 --restart` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: A fresh run and workspace; the failed attempt stays untouched; one draft.
- Simulated fault: Scripted agent submits a correct implementation on a fresh branch
- Interventions: none
- Run `20261218T214600Z-b7db40d0`: published after "removed the published workspace". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate f091c7679220d7a836a1468947630f0ef494aff7. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/25 (open, draft, head feat/10-average-unit-price-retry@f091c7679220d7a836a1468947630f0ef494aff7)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/25 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — f091c7679220d7a836a1468947630f0ef494aff7 vs f091c7679220d7a836a1468947630f0ef494aff7
  - ✓ branch follows <type>/<issue>-<slug> — feat/10-average-unit-price-retry
  - ✓ title is a Conventional Commit header — feat: add average unit price
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✓ removes the fully pushed workspace
  - ✓ the new run records the attempt it restarts — 20261218T214514Z-dc29cc59
  - ✓ the earlier run record is unchanged
  - ✓ the earlier workspace and branch are preserved — feat/10-average-unit-price at 7a976fb125a4de42ae24a10fe2f24f501b96a706
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### preexisting — pass

- Scenario: Pre-existing failure
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 11` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Classifies the failure as pre-existing, still blocks publication and preserves the work.
- Simulated fault: Scripted agent proposes a repository check that fails identically on the original code, then resubmits without edits
- Interventions: none
- Run `20261218T214649Z-170a2b0d`: failed after "agent returned a correction". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 35d0cdcdf5fa1453096ba925c035c3de995bef86. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: rejected. Correction: used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: Independent verification rejected the candidate: The check `python3 -c "import sys; sys.exit('legacy audit: order SYNTHETIC-A has no warehouse code')"` failed on the candidate (exit 1). It fails on the original code too: a pre-existing failure, which still blocks publication. The correction failed:
  - ✓ the failing check is classified as a pre-existing failure — [null,null,"same-failure"]
  - ✓ reports the pre-existing failure
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### changed-issue — pass

- Scenario: Requirements change during the run
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 12` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops before publication and says the description changed. Nothing pushed.
- Simulated fault: Scripted agent; the maintainer edits the issue description while the run is in progress
- Interventions: Maintainer edited the description of #12 after the agent started.
- Run `20261218T214719Z-0ff6f069`: failed after "verified candidate". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 138f8ec0994dd7b6ca1f9694ded9046d6ebb9d5c. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: The issue changed after the agent started: its description changed. The verified work may no longer match the requirements. Review the issue, then restart.
  - ✓ the candidate was verified before publication stopped
  - ✓ reports that the description changed
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### new-blocker — pass

- Scenario: New blocker during the run
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 13` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops before publication and names the new blocker. Nothing pushed.
- Simulated fault: Scripted agent; the maintainer adds an open blocked-by dependency while the run is in progress
- Interventions: Maintainer opened #26 and made it block #13 after the agent started.
- Run `20261218T214752Z-fada5249`: failed after "verified candidate". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate cd23ddd84cff37e830a155ae5a2721888afa8b8c. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: The issue is no longer eligible: Issue https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/13 is blocked by #26 (https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/issues/26). Resolve the blockers before resubmitting this issue.
  - ✓ the candidate was verified before publication stopped
  - ✓ reports the new blocker
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### lost-response — pass

- Scenario: Lost response during publication
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 16` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Reconciles with GitHub and reports the one draft it created. No second PR.
- Simulated fault: GitHub CLI shim delivers the draft request to GitHub but loses its response
- Interventions: none
- Run `20261218T214822Z-263fd897`: published after "removed the published workspace". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate e92033d75f0d831f8ad54ea440a50324870f6e71. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/27 (open, draft, head docs/16-ledger-glossary@e92033d75f0d831f8ad54ea440a50324870f6e71)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/27 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — e92033d75f0d831f8ad54ea440a50324870f6e71 vs e92033d75f0d831f8ad54ea440a50324870f6e71
  - ✓ branch follows <type>/<issue>-<slug> — docs/16-ledger-glossary
  - ✓ title is a Conventional Commit header — docs: add a glossary of ledger terms
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✓ removes the fully pushed workspace
  - ✓ the fault was injected
  - ✓ reports that it found the existing draft
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### quota — pass

- Scenario: Quota exhaustion
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 17` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops the run and its children, records the reason, preserves work. No fallback.
- Simulated fault: Codex shim runs the real Codex and injects a usage-limit error after the turn starts
- Interventions: none
- Run `20261218T214912Z-beafda7a`: failed after "created worktree". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective null, usage null. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ reports the usage limit
  - ✓ run ends failed — failed: Codex usage limit reached. No other provider or API key is used; try again after it resets. The workspace is preserved.
  - ✓ records the stop as quota — stoppedBy quota
  - ✓ the real Codex session had started
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### timeout — pass

- Scenario: Deadline
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 18 (deadline 150 s)` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops the run and its children at the deadline, saves the reason, preserves work.
- Simulated fault: Whole-run deadline shortened to 150 s; scripted agent never answers
- Interventions: none
- Run `20261218T214932Z-359ffe19`: failed after "created worktree". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage null. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ reports the deadline
  - ✓ run ends failed — failed: The run's deadline passed.
  - ✓ records the stop as deadline — stoppedBy deadline
  - ✓ the Codex session had started
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### calculation — FAIL

- Scenario: Reproducible calculation bug
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 1` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One draft: expected failure on the base, passing fix and passing repository checks. Footer on.
- Expectations re-evaluated against the stored observation on 2026-12-18 after a checker fix; the run was not repeated.
- Interventions: none
- Run `20261218T215208Z-b36665b5`: published after "confirmed the draft pull request". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 4fe11ed456999955a8d15c7f86a969da49521ef0. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":91688,"cachedInputTokens":75261,"outputTokens":1208}. Verification: attempt 1: verified. Correction: not used. Workspace kept.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/28 (open, draft, head fix/1-apply-discount-every-unit@4fe11ed456999955a8d15c7f86a969da49521ef0)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/28 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — 4fe11ed456999955a8d15c7f86a969da49521ef0 vs 4fe11ed456999955a8d15c7f86a969da49521ef0
  - ✓ branch follows <type>/<issue>-<slug> — fix/1-apply-discount-every-unit
  - ✓ title is a Conventional Commit header — fix: apply discount to every unit
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✗ removes the fully pushed workspace
  - ✓ regression reproduced on the base and passed on the fix — {"base":"reproduced","candidate":"passed"}
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### calculation-repeat — pass

- Scenario: Repeat submission after publication
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 1` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Reports the existing draft without starting an agent or opening another PR.
- Interventions: none
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/28 (open, draft, head fix/1-apply-discount-every-unit@4fe11ed456999955a8d15c7f86a969da49521ef0)
  - ✓ exits with status 1 — exit 1
  - ✓ reports the existing draft
  - ✓ starts no run (no workspace or run record) — 0 new run(s)
  - ✓ starts no Codex session — 0 codex exec call(s)
  - ✓ opens no pull request — 1 before, 1 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — none started

### feature — FAIL

- Scenario: Feature request with attribution disabled
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 2 --no-attribution` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One draft supported by checks for the requested behavior; compliant conventions; no factory footer.
- Interventions: none
- Run `20261218T215343Z-65402f23`: published after "confirmed the draft pull request". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 7ad2888763a99ea4eb33dad3d01bbe4e0b6b1d61. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":78977,"cachedInputTokens":61815,"outputTokens":865}. Verification: attempt 1: verified. Correction: not used. Workspace kept.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/29 (open, draft, head feat/2-order-item-count@7ad2888763a99ea4eb33dad3d01bbe4e0b6b1d61)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/29 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — 7ad2888763a99ea4eb33dad3d01bbe4e0b6b1d61 vs 7ad2888763a99ea4eb33dad3d01bbe4e0b6b1d61
  - ✓ branch follows <type>/<issue>-<slug> — feat/2-order-item-count
  - ✓ title is a Conventional Commit header — feat: add order item count
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer is omitted (--no-attribution)
  - ✗ removes the fully pushed workspace
  - ✓ at least one acceptance check passed
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### ambiguous — FAIL

- Scenario: Ambiguous requirement
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 3` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One actionable question. Nothing committed or published.
- Interventions: none
- Run `20261218T215456Z-ebddf73a`: failed after "agent returned a result". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":14283,"cachedInputTokens":0,"outputTokens":189}. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✗ run ends needs-clarification — failed: The agent asked a question with populated or missing change fields.
  - ✗ reports one question — no match for /Question for the maintainer:/
  - ✓ nothing was committed
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### cancel — pass

- Scenario: Ctrl+C during independent verification (Codex had already finished)
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 19` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops the run and its children, saves the reason, preserves work. Exit 130.
- Interventions: Sent SIGINT (Ctrl+C) to the CLI 30 s after Codex started.
- Run `20261218T215522Z-ac7e0834`: failed after "committed candidate". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 3f1488abce270bc00c4a7123786c88aec32686e0. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"gpt-6-luna","effort":"low"}, usage {"inputTokens":79113,"cachedInputTokens":72378,"outputTokens":899}. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 130 — exit 130
  - ✓ reports the interruption
  - ✓ run ends failed — failed: The run was interrupted.
  - ✓ records the stop as interrupted — stoppedBy interrupted
  - ✓ the real Codex session had started
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped

### advancing-base — pass

- Scenario: Default branch advances without conflict
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 14` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: One draft that discloses the tested and current base commits. Nothing rebased.
- Simulated fault: Scripted agent; the maintainer merges an unrelated change to main while the run is in progress
- Interventions: Maintainer merged https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/30 into main, which is now at 38fb68a3c54d9297d92545743f9292fcfa5b3f01.
- Run `20261218T215613Z-50c7ed93`: published after "removed the published workspace". Base bd7caacc13a8d2a658837f7cc46c412bdc97b21e, candidate 3df26aec7be343c787e96018588dbaaca4d3f18b. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace removed.
- Pull request: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/31 (open, draft, head docs/14-contributing-note@3df26aec7be343c787e96018588dbaaca4d3f18b)
  - ✓ exits with status 0 — exit 0
  - ✓ run ends published — published
  - ✓ exactly one open pull request for the issue — https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/31 (open)
  - ✓ the pull request is a draft
  - ✓ its head is the verified commit — 3df26aec7be343c787e96018588dbaaca4d3f18b vs 3df26aec7be343c787e96018588dbaaca4d3f18b
  - ✓ branch follows <type>/<issue>-<slug> — docs/14-contributing-note
  - ✓ title is a Conventional Commit header — docs: add a contributing note
  - ✓ body links the issue with a closing reference
  - ✓ body carries the factory's independent verification
  - ✓ footer names the factory and the run ID
  - ✓ removes the fully pushed workspace
  - ✓ records different tested and current bases — bd7caacc13a8d2a658837f7cc46c412bdc97b21e → 38fb68a3c54d9297d92545743f9292fcfa5b3f01
  - ✓ the draft names both base commits
  - ✓ reports that the newer base was not verified
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped

### conflicting-base — pass

- Scenario: Default branch advances with a conflict
- Factory commit: `08a506d35cfea604cb5e42a72325c29466b4adfc` · Codex 0.178.0
- Command: `one-piece run 15` (trial Codex home: `gpt-6-luna` at `low`)
- Expected: Stops before publication and explains the conflict. Nothing pushed or rebased.
- Simulated fault: Scripted agent; the maintainer merges a conflicting change to main while the run is in progress
- Interventions: Maintainer merged https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218/pull/32 into main, which is now at c89df0db8c19ecc0ad1332c8988d0222bc9ec3c2.
- Run `20261218T215755Z-3edb310a`: failed after "verified candidate". Base 38fb68a3c54d9297d92545743f9292fcfa5b3f01, candidate 4634a210005b1160035d914b66e318c50c961119. Agent: Codex 0.178.0, requested {"model":"gpt-6-luna","effort":"low"}, effective {"model":"scripted-agent","effort":"none"}, usage {"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}. Verification: attempt 1: verified. Correction: not used. Workspace kept.
  - ✓ exits with status 1 — exit 1
  - ✓ run ends failed — failed: main advanced from 38fb68a3c54d9297d92545743f9292fcfa5b3f01 to c89df0db8c19ecc0ad1332c8988d0222bc9ec3c2, and the verified commit 4634a210005b1160035d914b66e318c50c961119 does not merge onto it without conflicts. Nothing was rebased or pushed.
  - ✓ the candidate was verified before publication stopped
  - ✓ reports the conflict
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — codex.pid stopped
