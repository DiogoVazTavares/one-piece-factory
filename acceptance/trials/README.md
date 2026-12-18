# Controlled trials

**Issue [#12](https://github.com/DiogoVazTavares/one-piece-factory/issues/12).** These trials run the integrated `one-piece` CLI against a fresh disposable GitHub repository and record repeatable evidence for the [milestone-one acceptance trials](../../MILESTONE_1.md#acceptance-trials). Results for each session are in `results/<date>/`.

## Running

Prerequisites: macOS, Bun, Python 3.10+, the Codex CLI signed in with ChatGPT, and `gh auth login` with `repo` and `workflow` scopes.

```sh
bun --no-env-file acceptance/trials/harness.ts \
  --repo YOUR-OWNER/one-piece-acceptance-<unique-name> \
  [--root ~/.one-piece-trials/<name>] [--only id,id] [--skip id,id] \
  [--model gpt-6-luna] [--effort low] [--results DIR] [--list]
```

The first run calls `acceptance/setup.py --github` to create a **new public repository** with every fixture issue. It gives the checkout and the maintainer clone a synthetic repository-local Git identity, because an identity set by an `includeIf` rule for another directory does not apply under the trial root. Then it gives the maintainer's checkout some work in progress: a local branch, staged, unstaged and untracked files, and a `.env` marker. Trials run in the order `--list` shows. Pass the same `--root` to run more trials against the same repository. Records for repeated trials are replaced; the rest are kept.

`--restart` adds `--restart` to the selected trials, for a fresh attempt after an unsuccessful run, as a maintainer would. `--recheck id,id` re-evaluates recorded trials against their stored observations after a checker fix, without running them again.

Most trials use up their fixture issue. Run the whole set again only against a new repository. The two base-branch trials merge changes into `main`, so they run last.

Trial state lives under `~/.one-piece-trials/` because the sandbox denies `/private/tmp`. That includes `ONE_PIECE_HOME`, run records, workspaces, shims and a maintainer clone. Nothing is written to `~/.one-piece` or `~/.codex`.

## What is live and what is simulated

Every trial runs the real CLI entry point (`src/cli.ts`) from the dirty checkout, with real GitHub, Git, hooks and Seatbelt. There are two exceptions. A **simulated** trial injects exactly one named fault, and the summary says which. Two stand-ins can be put first on `PATH`:

- **Codex shim** (`codex-shim.ts`) passes `login`, `--version` and `sandbox` to the real Codex. Sign-in checks, isolation probes, hooks and verification therefore keep real enforcement. Only `codex exec` changes, depending on the trial:
  - `passthrough` runs the real Codex and records its process ID.
  - `scripted` replays a prepared turn: workspace edits, then a handoff, optionally pausing for a maintainer action.
  - `quota` runs the real Codex and injects a usage-limit error once the turn starts.
  - `unconfined-sandbox` runs `codex sandbox` commands without Seatbelt.
- **GitHub CLI shim** (`gh-shim.ts`) passes every call to the real `gh`, except that it can fail the blocked-by dependency listing with HTTP 404, or lose the response to the first draft request after GitHub has acted on it.

The factory gives Codex and `gh` explicit environments, so each shim reads its instructions from a file beside it, never from environment variables. Live Codex sessions use a trial-only `CODEX_HOME`. It links to the ChatGPT sign-in in `~/.codex` and sets the model and effort with `--model` and `--effort`. The factory reads them from there, exactly as it reads `~/.codex/config.toml`. The signed-out trial uses a Codex home with no sign-in. The timeout trial calls the CLI's `main` with a 150-second deadline (`deadline-entry.ts`) instead of 60 minutes.

Maintainer actions during a run, such as editing the issue, adding a blocker or merging to `main`, come from the harness and are listed as interventions. A merge goes through a pull request with the required checks, from a separate clone. Human interventions, if any, are added to the results by hand.

## What every trial records

- The expected outcome, and the observed exit status, output, run records and remote state.
- For each new run, the milestone baseline: issue snapshot, base and candidate commits, Codex version, requested and effective model and effort, token usage, verification attempts and their reasons, correction, publication and failure.
- Pull requests and remote branches for the issue, before and after.
- **Checkout integrity:** files, index, `HEAD`, refs, stash and Git configuration, compared before and after. Two kinds of addition are allowed: the factory's own `refs/one-piece/` refs, and branches it created for the issue's runs, with their remote-tracking refs once pushed.
- Whether any Codex process the factory started is still alive.

`results/<date>/SUMMARY.md` is the readable record. `trials.json` holds everything, with local paths shortened to `~` and `<trial-root>`.
