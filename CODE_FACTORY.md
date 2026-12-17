# One Piece Factory

**Design handoff · 17 December 2026 · Milestone one in development.**

The maintainer of several personal GitHub projects wants to choose a ticket, leave the engineering work to the factory, then review and possibly merge the result. The factory should return either a PR with credible evidence or a specific reason it stopped. A human owns the merge.

**For the next agent** — Start with the [milestone-one specification](MILESTONE_1.md). The maintainer chose a disposable GitHub repository for controlled trials and `budget` for the first real pilot. Implementation and live trials require an explicit request.

Read the [design history](DESIGN_HISTORY.md) for the reasoning and examples behind these choices.

## Decisions and preferences

- **CLI first, local first.** Run on a local Mac from a terminal or any coding app with shell access, including T3 Code, Codex and Claude Code. GitHub supplies issues, dependency relationships, CI results and PRs. Skip GitHub commands, bot progress comments and an initial dashboard.
- **One explicit submission, one issue, then stop.** A blocked issue does not authorize work on its prerequisites. Opt-in backlog automation may come later.
- **Strict TypeScript on Bun.** Use Bun as the runtime and package manager, `bun test` for tests, `tsc --noEmit` for type checking and `Bun.spawn` for subprocesses. Keep dependencies small and leave Effect out. Target repositories keep their own toolchains.
- **Let the agent decide how to engineer the change.** Repositories include web, mobile, backend and mixed projects. Codex discovers conventions, scripts, instructions and skills. Require no factory configuration in the repository. Avoid a project-type registry or fixed sequence of specialists.
- **Keep roles configurable over time.** Support global defaults, then repository preferences, then per-run overrides, with the last applicable setting winning. Allow a different harness, model, effort, instructions and skills per role where supported. Repository settings cannot silently widen permissions or change billing.
- **Keep the factory small.** Earlier designs included a workflow engine and multiple services. Revisit complexity only when actual runs demonstrate a need.

## First milestone — one ticket to one draft PR

Install the CLI once per machine. From a trusted local checkout with a working test command, run the following command in the foreground.

```sh
one-piece run 42
```

Can the maintainer leave one issue with Codex and come back to a useful draft? The factory has 60 minutes for the whole run, including verification and at most one correction after a failed check.

1. **Check eligibility.** Resolve the repository and issue, check dependencies and look for existing work by repository and issue number. Confirm ChatGPT authentication and enforce the required permissions before coding.
2. **Isolate the work.** Record the remote default branch’s commit and create a separate worktree. Leave the original checkout untouched and keep publishing credentials with the factory.
3. **Give the agent the goal.** One Codex session prepares the environment, implements, tests and reviews the change. It proposes a branch name, commit message, changed files, checks and PR content. The factory validates the proposal, creates the branch, stages the intended files and records the commit it creates.
4. **Verify independently.** The agent identifies the regression test and expected failure. The factory replays the test on the original code and the committed fix, checks the failure reason and runs repository checks. A correction requires a new factory commit and fresh evidence. See [verification](MILESTONE_1.md#3-verify-the-proposed-commit) for other change types.
5. **Publish once.** Recheck eligibility and mergeability, push the verified branch and confirm one linked draft PR. Print the URL, report CI status if known and clean up the published workspace. Independent review and CI monitoring come in milestone two.

Use `gh`, Git and `codex exec --json --output-schema …` as child processes. Keep the Codex event stream internal. Show concise progress and save a local run record and sanitized diagnostics outside the checkout.

**Failure behavior** — If blocked, print the dependency. If the requirement is ambiguous, print the exact question. If checks fail, quota runs out or the deadline expires, preserve the worktree and report the last completed action. If publication is uncertain, look for the existing PR before retrying. Never merge, start another issue or report unverified work as passed.

**Safety** — A worktree separates files. The factory must also restrict processes, filesystem access and network access, keep publishing credentials private and avoid production services. Stop if those boundaries cannot be enforced. Ticket text cannot change them.

### How to know the first milestone works

Run the [controlled acceptance trials](MILESTONE_1.md#acceptance-trials) first. Then use the [`budget` pilot](MILESTONE_1.md#budget-pilot) to assess whether the maintainer would review the result without further work. Record human interventions and check that the original checkout stays unchanged in every trial.

## Architecture to grow into

The [responsibility guide](RESPONSIBILITIES.html) shows two owners. The **agent** chooses the engineering approach, writes code and tests, and interprets failures. The **factory** controls permissions, Git operations, independent checks, publication and recovery. The agent’s choice of model and tools is an implementation detail.

```text
Terminal or coding app
        |
    factory CLI
        |
    one issue run  ---- GitHub and Git
        |          ---- local run record and evidence
        |
    Codex session  ---- repository instructions, skills and tools
```

A run can eventually own several independent sessions. Start with one. When independent review arrives, give a fresh reviewer the original ticket and exact diff. Return actionable findings to the lead agent, repeat checks after edits and bound repair attempts. Tie review, QA and CI evidence to the final commit. A later commit invalidates earlier approval. Promote the PR only when the agreed checks pass.

## Roadmap in implementation order

Timing is relative. Each milestone earns the next through observed results. There are no calendar commitments.

| Order | Deliverable | When it is worth moving on |
|---|---|---|
| 1 · First | [Foreground Bun CLI to draft PR](MILESTONE_1.md) | Controlled trials pass and the maintainer finds the pilot draft useful. |
| 2 · Next | Review-ready delivery. Add independent Codex review, bounded fixes, acceptance evidence and CI monitoring. Support browser, simulator or API evidence when relevant. | The maintainer can judge correctness and remaining risk directly from the PR. |
| 3 · Daily use | Add issue URLs across repositories, public JSON output, a CLI skill, detached execution, status, logs, clarification, resume, a cancel command and explicit follow-up fixes for PR feedback. Introduce durable storage and a local worker when runs need to outlive the terminal. | A restart or quota pause can be recovered without duplicating work. |
| 4 · Configurable specialists | Layer global, repository and run settings. Add provider checks, optional human checkpoints and per-role delegation. Try Claude Code review or Antigravity QA only after billing and access checks. | A specialist can be swapped without changing issue handling or delivery. |
| 5 · Multiple projects | Add concurrency limits, isolated workers, priority and dependency scheduling. Start with explicitly submitted tickets. Later allow opt-in labels, approved dependency chains and backlog processing. Recheck prerequisites after human merges. | Independent tickets progress safely and blocked work waits. |
| 6 · Visibility and improvement | Add a dashboard for runs, waiting decisions, evidence and usage. Track review acceptance, retries, cost and failure patterns. Compare skills, prompts and harnesses against real outcomes. | The dashboard answers recurring questions that are awkward in the CLI. |
| 7 · Optional expansion | Explore remote or provider-hosted execution, stacked PRs, epic decomposition and MCP for clients without shell access. | Pursue each only for a demonstrated use case. |

GitHub chat commands and progress bots were explicitly declined. Future opt-in labels would select work, while the CLI remains the control interface.

## Research notes for later decisions

### Authentication and cost

The research covered subscription sign-in, API keys and provider-specific usage charges. No paid inference test established actual charges. Recheck authentication, organization rules, overages and effective settings before use. Account sign-in alone cannot guarantee zero additional spend.

See [Codex authentication](https://developers.openai.com/codex/auth), [Claude plan usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan), [Enterprise billing](https://support.claude.com/en/articles/11526368-how-am-i-billed-for-my-enterprise-plan) and [Antigravity plans](https://antigravity.google/docs/plans/).

### T3 Code as a reference

Research used [T3 Code at commit 0e60a16](https://github.com/pingdotgg/t3code/tree/0e60a16384eb216140e1bcf094803f632fe53ed7). T3 uses Codex App Server, Claude Agent SDK and Antigravity ACP. Its internal Effect clients are private workspace packages. The npm package named `effect-acp` is unrelated. Study the patterns and preserve [required notices](https://github.com/pingdotgg/t3code/blob/0e60a16384eb216140e1bcf094803f632fe53ed7/LICENSE) if copying code.

- Begin with [Codex non-interactive execution](https://developers.openai.com/codex/noninteractive) and [GitHub issue dependencies](https://docs.github.com/en/rest/issues/issue-dependencies). If live steering or approval callbacks become necessary, evaluate [App Server](https://developers.openai.com/codex/app-server) and [T3’s initialization example](https://github.com/pingdotgg/t3code/blob/0e60a16384eb216140e1bcf094803f632fe53ed7/packages/effect-codex-app-server/test/examples/codex-app-server-probe.ts). Generate types from the installed Codex version. T3’s pinned protocol already differed during research.
- For recovery, separate run IDs from provider session IDs. Record intended actions before dispatch and reconcile uncertain results. See [command receipts](https://github.com/pingdotgg/t3code/blob/0e60a16384eb216140e1bcf094803f632fe53ed7/apps/server/src/orchestration-v2/CommandReceiptStore.ts) and [replay tests](https://github.com/pingdotgg/t3code/blob/0e60a16384eb216140e1bcf094803f632fe53ed7/packages/effect-codex-app-server/src/replay.ts). Sanitize recordings before storing them.
- For multiple harnesses, compare [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) and [Antigravity ACP](https://antigravity.google/docs/cli/acp/). Defer a universal interface until a second integration shows what actually varies.
