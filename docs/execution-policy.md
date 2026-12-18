# Restricted execution

**Issue [#5](https://github.com/DiogoVazTavares/one-piece-factory/issues/5) · macOS · Codex CLI 0.178.**

The agent edits and tests the code. The factory owns Git writes, credentials and publication. One policy covers everything that runs repository-controlled code: the Codex session, its native helpers, and the hooks and checks the factory launches itself. Codex's native sandbox (Seatbelt on macOS) enforces it through a named permission profile, `one_piece`. The factory passes the same profile to `codex exec` and to `codex sandbox`, so both paths get the same limits.

## What the policy allows

| | Allowed | Denied |
|---|---|---|
| Write | The run's worktree, plus a private `HOME` and `TMPDIR` under `runs/<run-id>/sandbox/` | Everything else, including `/tmp`, the original checkout and all Git metadata |
| Read | The system, the worktree, the shared Git directory, toolchains from version managers on `PATH` (for example nvm or Bun), Codex's proxy certificates and helper links | The rest of the home directory, the checkout's own files, factory records, other runs, the system temporary directories |
| Network | Package registries and GitHub download hosts, through Codex's network proxy (`ALLOWED_DOMAINS` in `src/execution-policy.ts`) | Any other host, and direct connections that bypass the proxy |
| Environment | `PATH`, the private `HOME` and `TMPDIR`, locale and Git prompt settings | Tokens, API keys, `SSH_AUTH_SOCK` and every other caller variable |

Git metadata stays read-only: the worktree's `.git` file and the shared Git directory are outside the writable roots. The agent can run `git status`, `log` and `diff`, but it cannot branch, stage, commit, stash, tag or push.

Denials are explicit paths, listed when the run starts. Denying a directory also blocks lookups of paths beneath it, so the ancestors of allowed paths (for example the home directory itself) stay listable and only their other entries are denied. Codex shows the denied paths to the model, so the list stays small. Only toolchains in hidden version-manager directories are readable, and directories such as `~/Downloads` or `~/Library` are not. Symlinks inside private directories are skipped, and files created there after the run starts are not denied.

## Codex session

- Before launching, the factory requires `codex login status` to report ChatGPT. It then runs harmless probes in the sandbox and stops if any boundary is not enforced: writes to the checkout, Git directories and `/tmp`, reads of the run record, the checkout's files and known credential files, secret environment variables, an unlisted host and a direct connection. A probe that gets through is cleaned up.
- `codex exec --json --ignore-user-config --ignore-rules --output-schema …` runs with `forced_login_method="chatgpt"`, `model_provider="openai"`, `approval_policy="never"`, live web search, and hooks, apps, plugins, browser and computer use disabled. Only `model` and `model_reasoning_effort` carry over from `~/.codex/config.toml`. A run can override them. The child environment is explicit, with `CODEX_HOME` pointing at the ChatGPT sign-in. API keys are never passed.
- The run record stores the Codex session ID separately from the run ID. It also stores the Codex version, the requested and effective model and effort (read from Codex's session record), exit status, signal, timeout, token usage and a factory-written failure reason. `runs/<run-id>/agent/events.jsonl` keeps sanitized events: types, item IDs, commands, exit codes and changed paths, without command output, messages or reasoning. `result.json` keeps the structured response.
- `codex sandbox` for factory-launched commands uses a factory-owned `CODEX_HOME` with no configuration in it. The agent cannot write to it.

## Handoff

The agent returns `HANDOFF_SCHEMA` from `src/handoff.ts`. It contains the outcome, a summary, one question or a proposed branch name and commit message, and every changed file with a reason. The factory:

1. Checks that the worktree is still detached at the base commit with an untouched index. Every changed path, including new and deleted files, must match the proposal. Unexplained or missing files reject the proposal before any Git write.
2. Creates the branch through the existing collision checks. A collision leaves the run ready for another name.
3. Stages exactly the proposed paths, using literal pathspecs, and confirms the staged set.
4. Runs the repository's `pre-commit` and `commit-msg` hooks under the same policy, honouring `core.hooksPath`.
5. Commits with hooks otherwise disabled, checks that the commit's parent and files match the proposal, and records `candidate: { branch, commit, files }` for verification in #7.

A failure after the branch exists, such as a hook rejecting the message, marks the run failed and keeps the work.

## Limits

- macOS only. On other platforms, or without the Codex CLI, isolation cannot be confirmed and the run stops.
- Toolchains outside hidden version-manager directories in the home directory, such as `~/go/bin` or `~/Library/pnpm`, are not readable inside the sandbox. Homebrew and system tools are.
- Dependencies download into the private home for each run. Shared caches are not reused.
- The 60-minute deadline and process-tree cancellation belong to [#10](https://github.com/DiogoVazTavares/one-piece-factory/issues/10). A session timeout stops Codex itself.
- `one-piece run` still stops after preparing the workspace. [#6](https://github.com/DiogoVazTavares/one-piece-factory/issues/6) connects the agent with a brief and live progress.
