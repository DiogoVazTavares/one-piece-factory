# Trial notes: 2026-12-18

These are maintainer-side observations to read alongside [SUMMARY.md](SUMMARY.md) and `trials.json`, which the harness generated from the complete pass against [one-piece-acceptance-issue12-d-20261218](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-d-20261218). That pass ran factory commit `08a506d` with Codex 0.178.0. Live sessions used `gpt-6-luna` at `low` effort.

## Outcome

21 of 24 trials met every expectation. All 15 simulated trials and 6 of 9 live trials passed. The live passes covered eligibility, duplicates, repeat submissions and Ctrl+C during verification. The three failures are two factory defects, both found by live Codex sessions:

| Trial | What happened | Defect | Fix |
|---|---|---|---|
| `calculation`, `feature` | One verified draft each, correctly published. Cleanup then kept the workspace because tests had left ignored `__pycache__/` directories, and reported it as "changes that were not published". | [#33](https://github.com/DiogoVazTavares/one-piece-factory/issues/33) | [#36](https://github.com/DiogoVazTavares/one-piece-factory/pull/36) |
| `ambiguous` | The agent asked one clear question and left every change field empty. It also listed one `evidence` entry. `parseHandoff` rejected the question, the run failed and the question was never shown. | [#34](https://github.com/DiogoVazTavares/one-piece-factory/issues/34) | [#35](https://github.com/DiogoVazTavares/one-piece-factory/pull/35) |

The cancellation log shows Codex finished at 00:36 and the CLI received SIGINT at 00:44 while running a verification check. This pass establishes cancellation during verification only. The updated harness requires a live Codex PID at interruption and checks that the same process stopped. The [December 19 live rerun](../2026-12-19/SUMMARY.md) passed all 10 assertions. SIGINT reached the CLI while Codex was running, before any candidate or verification existed.

Both fixes were rerun live after merging. See [Rerun after #35 and #36](#rerun-after-35-and-36).

The `calculation` regression assertion was re-evaluated against the stored observation after a checker fix (`--recheck`); the run was not repeated. The factory had recorded the regression as `reproduced` on the base and `passed` on the fix.

## Rerun after #35 and #36

The rerun began at `0b937b9`, which includes factory `main` at `44603ee` (both fixes merged), against [one-piece-acceptance-issue12-e-20261218](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218), with the same model and effort. Generated records are in [`../2026-12-18-rerun/`](../2026-12-18-rerun/SUMMARY.md).

The archived reports identify the checkout for each attempt. The Luna trials ran at `0b937b9`, the Sol feature retry at `4accb88`, and the Sol ambiguous retry at `fb9292e` after #39. The summaries retain the original verdicts and now show each revision separately.

| Trial | Result |
|---|---|
| `calculation` | Pass. One verified draft. The regression was reproduced on the base and passed on the fix. Cleanup: "removed … discarding ignored build output: `__pycache__/`, `tests/__pycache__/`". **#33 confirmed fixed.** |
| `calculation-repeat` | Pass. Reports the existing draft. No agent, no new PR. |
| `ambiguous` | `gpt-6-luna`: passed, but the session ran no commands, so it would fail under #39 (record in `ambiguous-gpt-6-luna-attempt.json`). `gpt-6.1-sol` at `low`, after #39 merged, with `--restart`: pass. The run ended `needs-clarification` with one question. The factory observed 3 commands and labelled the evidence as agent-reported (66,524 input tokens, 473 output). **#34 and #38 confirmed fixed.** |
| `feature` | On `gpt-6-luna`/`low`: failed twice, once plainly and once with `--restart`. Both times the agent ran no commands and asked for permission ("Would you like me to continue…", "Please provide workspace tool access…"); the records are in [`feature-gpt-6-luna-attempts.json`](../2026-12-18-rerun/feature-gpt-6-luna-attempts.json). On `gpt-6.1-sol`/`low` with `--restart`: **pass**. One verified draft with no footer, and the workspace was removed after discarding `__pycache__/`. The generated summary keeps only this latest record. |

The `gpt-6-luna` `feature` failures are model behavior, not a regression. The factory gave each session the same `codex exec` arguments, apart from run paths, and briefs of the same size, and Codex printed no errors. The same trial published a verified draft in the complete pass. Across both passes, 4 of 8 live `gpt-6-luna`/`low` sessions returned without calling a single tool. That includes `ambiguous` in the complete pass, which reported evidence (`git status --short; rg --files`) that the event stream shows was never run. A question presented after no observed investigation is filed as [#38](https://github.com/DiogoVazTavares/one-piece-factory/issues/38) and fixed by [#39](https://github.com/DiogoVazTavares/one-piece-factory/pull/39). With that fix, the factory fails a question returned after zero observed commands, labels agent-reported evidence as reported, and shows the observed command count. The rerun's `ambiguous` pass on `gpt-6-luna` was also a session with no commands. With #39 merged, it was rerun on `gpt-6.1-sol` at `low` with `--restart` and passed with 3 observed commands. For the pilot, use the configured default model, not `gpt-6-luna` at `low`. `gpt-6.1-sol` at `low` completed the feature trial normally (68,209 input tokens, 940 output).

## Human interventions

None during the complete pass. Before it, the maintainer unlocked the SSH agent, which had stopped signing (see the outage below).

## Shakedown repositories

Three earlier repositories hold partial runs. They are kept for inspection and are not evidence:

- [one-piece-acceptance-issue12-20261218](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-20261218): the trial checkout had no Git identity. The maintainer's identity comes from an `includeIf` rule for another directory. The factory stopped with "Cannot create the commit. Check your Git identity", which is accurate. The harness now sets a synthetic repository-local identity.
- [one-piece-acceptance-issue12-b-20261218](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-b-20261218): found three harness bugs. The footer check didn't allow for the backticks around the run ID. The merge to `main` didn't wait for the second `conventions` run. The sandbox couldn't read the real Codex binary while the shim stood in for it, because the policy allows only the executable found on `PATH` and Codex re-executes itself to load `AGENTS.md`. Open maintainer PR #28 there is a leftover.
- [one-piece-acceptance-issue12-c-20261218](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-c-20261218): the SSH agent stopped signing partway through. The factory handled this well. A run that had already verified a corrected candidate stopped at "Cannot read the default branch of remote origin… Retry when connectivity is restored", pushing nothing and keeping the work. Later runs stopped while fetching the base, before creating any workspace. The harness now checks GitHub before every trial, so an outage stops the pass without using up fixture issues.

## Observations, not defects

- After a stop during the Codex session, "Last completed step" says `created worktree`, even though the sign-in check and isolation probes had passed and Codex had started.
- A run that fails before creating a workspace, such as on a fetch timeout, doesn't count as existing work: the next submission starts a new run without `--restart`. Nothing is lost, since there was no work.
- The sandbox policy allows reading only the `codex` executable found on `PATH`. If Codex is installed through a launcher script, its native binary may be unreadable. The trials showed this only through the shim; it hasn't been confirmed with a real npm install.
