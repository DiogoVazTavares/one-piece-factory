# Controlled trials: 2026-12-19

Repository: https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218 · Factory: 9778563df283bde746d400c30f57930a3bf7d2f4

The live cancellation trial passed all 10 assertions. The CLI received SIGINT at 00:13 while Codex was running and exited with status 130. The interrupted run was correctly recorded as failed.

**Live** trials ran the real CLI, Codex, GitHub and Seatbelt with no fault injected. **Simulated** trials injected the named fault; everything else stayed real.

| Trial  | Issue                                                                                       | Mode | Expected                                                                    | Observed                         | Exit | Elapsed | Checkout | Result |
| ------ | ------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------- | -------------------------------- | ---- | ------- | -------- | ------ |
| cancel | [#19](https://github.com/DiogoVazTavares/one-piece-acceptance-issue12-e-20261218/issues/19) | live | Stops the run and its children, saves the reason, preserves work. Exit 130. | failed: The run was interrupted. | 130  | 14 s    | intact   | pass   |

## Details

### cancel — pass

- Scenario: Ctrl+C during a live Codex session
- Factory commit: `9778563df283bde746d400c30f57930a3bf7d2f4` · Codex 0.178.0
- Command: `one-piece run 19` (trial Codex home: `gpt-6.1-sol` at `low`)
- Expected: Stops the run and its children, saves the reason, preserves work. Exit 130.
- Interventions: Sent SIGINT to the CLI while Codex PID 95480 was alive.
- Run `20261219T003232Z-ce196699`: failed after "created worktree". Base e7ea33c121613486a01ce5aada39bf4f7f250168, candidate none. Agent: Codex 0.178.0, requested {"model":"gpt-6.1-sol","effort":"low"}, effective null, usage null. Verification: none. Correction: not used. Workspace kept.
  - ✓ exits with status 130 — exit 130
  - ✓ reports the interruption
  - ✓ run ends failed — failed: The run was interrupted.
  - ✓ records the stop as interrupted — stoppedBy interrupted
  - ✓ SIGINT interrupted a live Codex session and that process stopped
  - ✓ preserves the workspace
  - ✓ pushes no branch — none
  - ✓ opens no pull request — 0 before, 0 after
  - ✓ maintainer checkout unchanged
  - ✓ no factory-started Codex process survives — real-codex.pid stopped
