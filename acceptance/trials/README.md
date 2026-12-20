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

The first run calls `acceptance/setup.py --github` to create a **new public repository** with every fixture issue. It gives the checkout and the maintainer clone a synthetic repository-local Git identity, because an identity set by an `includeIf` rule for another directory does not apply under the trial root. Then it gives the maintainer's checkout some work in progress: a local branch, staged, unstaged and untracked files, and a `.env` marker. Trials run in the order `--list` shows. Pass the same `--root` to run more trials against the same repository. Each attempt gets a separate shim directory and stored observation. The report shows the latest attempt for each trial, with the factory commit and Codex version captured at execution.

`--restart` adds `--restart` to the selected trials, for a fresh attempt after an unsuccessful run, as a maintainer would. `--recheck id,id` re-evaluates recorded trials against their stored observations after a checker fix, without running them again. Supply the original `--root` and `--repo`. Rechecks run offline using saved fixture metadata, workspace and branch observations, process states and fault markers. Older attempts without these inputs cannot be rechecked.

Most trials use up their fixture issue. Run the whole set again only against a new repository. The two base-branch trials merge changes into `main`, so they run last.

Trial state lives under `~/.one-piece-trials/` because the sandbox denies `/private/tmp`. That includes `ONE_PIECE_HOME`, run records, workspaces, shims and a maintainer clone. Nothing is written to `~/.one-piece` or `~/.codex`.

Run `bun test acceptance/trials` for offline regression tests. These use synthetic observations and a local stand-in for GitHub.

## What is live and what is simulated

Every trial runs the real CLI entry point (`src/cli.ts`) from the dirty checkout, with real GitHub, Git, hooks and Seatbelt. There are two exceptions. A **simulated** trial injects exactly one named fault, and the summary says which. Two stand-ins can be put first on `PATH`:

- **Codex shim** (`codex-shim.ts`) passes `login`, `--version` and `sandbox` to the real Codex. Sign-in checks, isolation probes, hooks and verification therefore keep real enforcement. Only `codex exec` changes, depending on the trial:
  - `passthrough` runs the real Codex and records its process ID.
  - `scripted` replays a prepared turn: workspace edits, then a handoff, optionally pausing for a maintainer action.
  - `quota` runs the real Codex and injects a usage-limit error once the turn starts.
  - `unconfined-sandbox` runs `codex sandbox` commands without Seatbelt.
- **GitHub CLI shim** (`gh-shim.ts`) passes every call to the real `gh`, except that it can fail the blocked-by dependency listing with HTTP 404, or lose the response to the first draft request after GitHub has acted on it.

The factory gives Codex and `gh` explicit environments, so each shim reads its instructions from a file beside it, never from environment variables. Live Codex sessions use a trial-only `CODEX_HOME`. It links to the ChatGPT sign-in in `~/.codex` and sets the model and effort with `--model` and `--effort`. The factory reads them from there, exactly as it reads `~/.codex/config.toml`. The signed-out trial uses a Codex home with no sign-in. The trial entry point passes the Codex shim directly to the CLI's `main`. The timeout trial also sets a 150-second deadline.

Maintainer actions during a run, such as editing the issue, adding a blocker or merging to `main`, come from the harness and are listed as interventions. A merge goes through a pull request with the required checks, from a separate clone. Human interventions, if any, are added to the results by hand.

## What every trial records

- The expected outcome, and the observed exit status, output, run records and remote state.
- For each new run, the milestone baseline: issue snapshot, base and candidate commits, Codex version, requested and effective model and effort, token usage, verification attempts and their reasons, correction, publication and failure.
- Pull requests before and after the trial, and remote branches for the issue after the trial.
- **Checkout integrity:** files, index, `HEAD`, refs, stash and Git configuration, compared before and after. Every pre-existing ref must retain its SHA. Two kinds of addition are allowed: the factory's own `refs/one-piece/` refs, and branches it created for the issue's runs, with their remote-tracking refs once pushed.
- Whether any Codex process the factory started is still alive. The cancellation trial sends SIGINT on the session-start progress event after confirming the real Codex PID is alive, then checks that PID stopped.
- For published drafts, the final verification must have passed the repository suite and all other checks. Its candidate, run record, publication and remote head must agree.

`results/<date>/SUMMARY.md` is the readable record. `trials.json` holds everything, with local paths shortened to `~` and `<trial-root>`. Both exported files use the same redaction for common credential formats. Inspect them before sharing. Keep raw observations, logs and trial state private.
