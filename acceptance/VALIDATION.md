# Validation: 2026-12-16

`python3 -m unittest discover -s acceptance/tests -v` passed. Two fresh
local repositories had identical Git trees and clean working directories.
Each baseline passed three tests. A new per-unit discount regression failed
before the formula correction and passed afterward. Intentional check failure
returned nonzero; SIGINT stopped the paused check; removing markers restored
passing checks. Main-branch pre-commit hooks rejected commits.

Online setup completed against:
https://github.com/DiogoVazTavares/one-piece-acceptance-issue2-c-20261216

See `verified-fixture.json` for actual issue IDs and URLs. The GitHub API readback
confirmed issue #6 is natively blocked by #5. Main protection requires `tests`
and `conventions`, enforces administrators and linear history. Issue #4 is
closed and draft PR #8 claims issue #7. No live Codex run was used.

Two earlier online attempts exposed setup defects that were corrected:

- `one-piece-acceptance-issue2-20261216`: baseline only; label creation collided
  with GitHub's built-in `wontfix`. Labels now use create with force.
- `one-piece-acceptance-issue2-b-20261216`: issues and draft PR exist, but setup
  stopped before protection when an updated tracked map prevented branch switch.
  The map is now local output excluded from the draft commit.

These partial disposable repositories remain for inspection; no repositories
were deleted. Use the `c` repository above for acceptance trials. Two clean
setups are proven offline; only one complete online setup was needed.
