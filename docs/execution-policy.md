# Restricted execution

**Issue [#5](https://github.com/DiogoVazTavares/one-piece-factory/issues/5) · macOS · Codex CLI 0.178.**

The agent edits and tests the code. The factory owns Git writes, credentials and publication. One policy covers everything that runs repository-controlled code: the Codex session, its native helpers, and the hooks and checks the factory launches itself. Codex's native sandbox (Seatbelt on macOS) enforces it through a named permission profile, `one_piece`. The factory passes the same profile to `codex exec` and to `codex sandbox`, so both paths get the same limits.

## What the policy allows

| | Allowed | Denied |
|---|---|---|
| Write | The run's worktree, plus a private `HOME` and `TMPDIR` under `runs/<run-id>/sandbox/` | Everything else, including `/tmp`, the original checkout and all Git metadata |
| Read | Minimal system files, the worktree, an isolated Git view, supported toolchains, Codex proxy certificates and helper links | The rest of the home directory, the original checkout and shared Git directory, factory records, other runs, the system temporary directories |
| Network | Package registries, toolchain downloads and selected GitHub hosts, through Codex's network proxy (`ALLOWED_DOMAINS` in `src/execution-policy.ts`) | Any other host, and direct connections that bypass the proxy |
| Environment | `PATH`, the private `HOME` and `TMPDIR`, locale and Git view settings | Tokens, API keys, `SSH_AUTH_SOCK` and every other caller variable |

The profile starts from Codex's `:minimal` read access and explicitly denies shared `/private/tmp`. Only the run's workspace, private home and temporary directory are writable. Private files created after startup remain outside the read allowlist.

The factory initializes a separate Git directory for the sandbox and fetches only the pinned base commit at depth one. It sets `GIT_DIR` and `GIT_WORK_TREE` so `git status`, `log` and `diff` work without access to the original Git configuration, remotes, private refs or unrelated objects. Before running commit hooks, the factory adds the staged tree and selected branch to this view. The sandbox cannot write to either Git directory.

## Codex session

- Before launching, the factory requires `codex login status` to report ChatGPT. It then runs harmless probes in the sandbox and stops if any boundary is not enforced: writes to the checkout, Git directories and `/tmp`, reads of the run record, the checkout's files and known credential files, secret environment variables, an unlisted host and a direct connection. Every expected probe must report exactly one valid observation. Unexpected, missing, malformed or duplicate results stop the run. The factory removes any probe files and temporary ref.
- `codex exec --json --ignore-user-config --ignore-rules --output-schema …` runs with `forced_login_method="chatgpt"`, `model_provider="openai"`, `approval_policy="never"`, live web search, and hooks, apps, plugins, browser and computer use disabled. Only `model` and `model_reasoning_effort` carry over from `~/.codex/config.toml`. A run can override them. The child environment is explicit, with `CODEX_HOME` pointing at the ChatGPT sign-in. API keys are never passed.
- The run record stores the Codex session ID separately from the run ID. It also stores the Codex version, the requested and effective model and effort (read from Codex's session record), exit status, signal, timeout, token usage, the number of command executions observed in the event stream and a factory-written failure reason. The factory writes each sanitized event to `runs/<run-id>/agent/events.jsonl` before reporting progress. It retains event types, IDs, recognized operation names, exit codes, file counts, token counts and classified errors. It discards raw commands, paths, output, messages and reasoning. Only a bounded tail of stderr is held in memory. `result.json` keeps the structured response. Loading the run validates the agent fields and artifact paths.
- Native helper agents are threads of the same Codex process. They inherit its permission profile, environment, network proxy and deadline, so stopping the session stops them. `agents.max_threads=4` and `agents.max_depth=1` bound them, and helpers cannot start helpers.
- `codex sandbox` for factory-launched commands uses a factory-owned `CODEX_HOME` with no configuration in it. The agent cannot write to it. Verification gives each clean copy its own policy: the copy is the only writable root, with a fresh private home, temporary directory, Codex configuration and Git view. Its probes also confirm that the agent's worktree is neither readable nor writable.

## Handoff

The agent returns `HANDOFF_SCHEMA` from `src/handoff.ts`. It contains the outcome and a summary, then either one question or a change: its type, a branch name, commit message, every changed file with a reason, setup commands, proposed checks marked acceptance or repository with a test marker for test-based acceptance checks, evidence, a self-review, risks and suggested PR content. A bug fix adds its regression test, the command that runs it, its test-only files, the expected failure and two markers: text showing the test ran and text showing the defect. `parseHandoff` rejects missing, oversized or inconsistent fields, including test files the change does not list. Changes require a null question. Questions require null or empty values for every change field. A question may carry evidence and risks, which the CLI shows beside the question, labelled as the agent's report. The factory prints the number of command executions it saw complete during the attempt that produced the displayed evidence. For a corrected candidate, this count covers only the correction. A question asked after none is not a product decision: the run fails with the question in its reason, and the maintainer resubmits with `--restart`. The factory:

1. Checks that the worktree is still detached at the base commit with an untouched index. Every changed path, including new and deleted files, must match the proposal. Unexplained or missing files reject the proposal before any Git write.
2. Creates the branch through the existing collision checks. A collision leaves the run ready for another name.
3. Stages exactly the proposed paths, using literal pathspecs, and confirms the staged set.
4. Runs the repository's `pre-commit` and `commit-msg` hooks under the same policy, honouring `core.hooksPath`. The factory copies regular executables from the default Git hooks directory into the isolated view. Hooks that rely on adjacent private files or replace the message file cannot run unchanged. The factory creates the hook message exclusively, keeps its file descriptor open and checks its identity after each hook. Hooks may edit the message in place. Replacement or a message larger than 1 MiB stops the handoff.
5. Commits with hooks otherwise disabled, checks that the commit's parent and files match the proposal, and records `candidate: { branch, commit, files }` for [verification](verification.md).

A failure after the branch exists, such as a hook rejecting the message, marks the run failed and keeps the work.

## Limits

- macOS only. On other platforms, or without the Codex CLI, isolation cannot be confirmed and the run stops.
- Only authenticated remote discovery and fetching receive transport credentials. Local Git operations disable automatic hooks and filesystem monitors. A path requiring an external Git filter, such as Git LFS, stops the operation. Commits requiring external signing also stop.
- Toolchains outside hidden version-manager directories in the home directory, such as `~/go/bin` or `~/Library/pnpm`, are not readable inside the sandbox. The profile permits standard Apple Silicon Homebrew tool locations and selected version managers listed in `src/execution-policy.ts`.
- Dependencies download into the private home for each run. Shared caches are not reused.
- The runner measures 60 minutes from submission. Every subprocess (GitHub CLI, Git, isolation probes, Codex, and verification commands) starts in its own session and is tracked by a run supervisor. On Ctrl+C, the deadline or quota exhaustion, the supervisor suspends identified processes with `SIGSTOP`, walks the tree again for new children and kills the group and any detached descendants it found. Native helpers are threads of the Codex process and stop with it. Each stage also checks the deadline before branch selection and again before committing. Remote actions are recorded as uncertain until confirmed, for publication to use.
- `one-piece run` stops after the factory [verifies the candidate](verification.md) in clean copies under this policy. The agent's evidence is never treated as verification. Publication is [#9](https://github.com/DiogoVazTavares/one-piece-factory/issues/9).
- Helpers are confirmed from Codex's session records: each helper's approval policy, sandbox and permission profile match the lead session's. In the live check, the model declined to attempt Git writes from a helper because the brief forbids them, so no denied write by a helper has been observed directly.

### Process cleanup limits

On macOS, the supervisor samples each launch tree with `libproc`. It matches processes adopted by launchd using their kernel identities and original parent identities. It also checks for shared output sockets during shutdown. Linux tests use an inherited launch marker. The CLI warns if output pipes remain open after the leader exits and cuts off stalled drains after 1.5 seconds.

Tracking is best effort. A detached process can escape discovery if its parent starts and exits between samples and the process closes both output streams. Process supervision does not replace the sandbox. If setup stops before a worktree exists, the factory allows up to three seconds for a separate local Git cleanup of the run's base ref.
