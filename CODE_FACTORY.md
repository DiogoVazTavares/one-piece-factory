# One Piece Factory

**Design handoff · 16 December 2026 · Research complete for initial scoping. No prototype exists.**

The maintainer of several personal GitHub projects wants to choose a ticket, leave the engineering work to the factory, then review and possibly merge the result. The factory should return either a PR with credible evidence or a specific reason it stopped. A human owns the merge.

**For the next agent** — Start with the decisions and first milestone below. The roadmap is ordered by priority, not a backlog authorized for implementation. Resume the design discussion unless the maintainer explicitly asks to build. No pilot repository or issue has been chosen.

Read the [design history](DESIGN_HISTORY.md) for the reasoning and examples behind these choices.

## Decisions and preferences

- **CLI first, local first.** Run on a local Mac from a terminal or any coding app with shell access, including T3 Code, Codex and Claude Code. GitHub supplies issues, dependency relationships, CI results and PRs. Skip GitHub commands, bot progress comments and an initial dashboard.
- **One explicit submission, one issue, then stop.** A blocked issue does not authorize work on its prerequisites. Opt-in backlog automation may come later.
- **Plain TypeScript on Node.js.** Leave Effect out. Start with the installed Codex harness and existing ChatGPT sign-in. Avoid automatic fallback to separately billed APIs.
- **Let the agent decide how to engineer the change.** Repositories include web, mobile, backend and mixed projects. The agent should discover conventions, scripts, instructions and skills. Aim for zero required repository configuration. No project-type registry or fixed sequence of specialists.
- **Keep roles configurable over time.** Support global defaults, then repository preferences, then per-run overrides, with the last applicable setting winning. Allow a different harness, model, effort, instructions and skills per role where supported. Repository settings cannot silently widen permissions or change billing.
- **Keep the factory small.** Earlier designs included a workflow engine and multiple services. Revisit complexity only when actual runs demonstrate a need.

## Recommended first milestone — one ticket to one draft PR

Install the CLI once per machine. From a trusted local checkout with a working test command, use a single command (name undecided) to run a single foreground process.

```sh
<command> run 42
```

Choose a small bug with reproducible behavior and a clear expected result. The first experiment asks whether one Codex session can produce a change the maintainer would review without ongoing supervision. A draft gives him a real diff and CI results while independent review and automated CI enforcement are still pending.

1. **Check eligibility.** Infer the GitHub repository from the checkout. Read the issue and its blockers. Stop on a closed issue, unresolved or unreadable dependencies, or an existing factory branch or PR for that issue. Confirm subscription authentication before launching Codex.
2. **Prepare a separate Git worktree** from the current remote default branch. Record the base commit and use a predictable branch such as `factory/42`. Keep the original checkout untouched.
3. **Give one Codex session the goal.** Supply the issue and ask it to assess feasibility, plan as needed, implement, exercise the relevant behavior, review its diff and correct problems within a time limit. Let it choose the order and tools. Ask for a short structured result covering changes, evidence, remaining risks and any blocking question.
4. **Check the result and publish once.** Inspect the final diff. Have the CLI run the agreed pilot check itself and capture its exit status against the final code. If successful, push only the factory branch and open one draft PR linking the issue. Include what changed, verification results, unverified behavior and risks. Print the URL and exit.

The first version can use `gh`, Git and `codex exec --json --output-schema …` as child processes. Save a small local run record and diagnostic output outside the checkout. A foreground command and files are sufficient until background execution or recovery becomes important.

**Failure behavior** — If blocked, print the dependency. If the requirement is ambiguous, print the exact question. If checks fail, quota runs out or the deadline expires, preserve the worktree and report the last completed action. If publication is uncertain, look for the existing PR before retrying. Never merge, start another issue or report unverified work as passed.

**Safety** — A worktree separates files, not credentials or processes. Start with a trusted repository, restrict the agent’s write access, keep publishing credentials with the CLI and avoid production services. Treat ticket text as input rather than authorization to change these rules.

### How to know the first milestone works

| Trial | Observable result |
|---|---|
| Small reproducible bug | One draft PR, a regression check that fails before and passes after, and a concise explanation of the fix |
| Blocked issue | Blocker identified before coding, no branch or PR created |
| Missing product decision | One actionable question, no guessed behavior published |
| Failed check or interrupted run | No success claim, work preserved, failure visible locally |
| Same ticket submitted again | Existing work identified, no duplicate PR or agent run |

Check that the original checkout remains unchanged in every trial. The first milestone ends here. A draft is an intermediate deliverable toward the full review-ready goal.

## Architecture to grow into

The **factory** owns which work is authorized, isolation, limits, evidence, publication and recovery. The **lead agent** owns engineering decisions, including which specialists or skills to involve. A **harness** is the coding application running the agent, such as Codex. CLI, SDK, App Server and ACP are ways to control one. The underlying model is selected through that harness.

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
| 1 · First | Foreground CLI to draft PR, as above | The five trials behave predictably. Measure how often the maintainer intervenes. |
| 2 · Next | Review-ready delivery. Add independent Codex review, bounded fixes, acceptance evidence and CI checks. Support browser, simulator or API evidence when relevant. | the maintainer can judge correctness and remaining risk directly from the PR. |
| 3 · Daily use | Add issue URLs across repositories, JSON output, a CLI skill, status, logs, clarification and resume, cancel, and explicit follow-up fixes for PR feedback. Introduce durable storage and a local worker when runs need to outlive the terminal. | A restart or quota pause can be recovered without duplicating work. |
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

**Next discussion** — Choose a trusted pilot repository, a small issue and the command that demonstrates the fix. Decide whether the draft PR milestone is sufficient for the first trial. No provider abstraction, scheduler or dashboard decision is needed to begin.
