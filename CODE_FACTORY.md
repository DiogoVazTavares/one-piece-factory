# One Piece Factory

**Design handoff · 17 December 2026 · Milestone one in development.**

The maintainer of several personal GitHub projects wants to choose a ticket, leave the engineering work to the factory, then review and possibly merge the result. The factory should return either a PR with credible evidence or a specific reason it stopped. A human owns the merge.

**For the next agent** — Start with the [milestone-one specification](MILESTONE_1.md). The maintainer chose a disposable GitHub repository for controlled trials and `budget` for the first real pilot. Implementation and live trials require an explicit request.

Read the [design history](DESIGN_HISTORY.md) for the reasoning and examples behind these choices.

## Three phases

The scarce resource is the maintainer’s attention across projects. The phases describe what we want to improve. The [milestones](#roadmap-in-implementation-order) describe what to build next. We can study skills during delivery work. Giving the factory permission to choose work comes last.

| Phase                   | Question                                                                                 | Evidence of progress                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 · Reliable delivery   | Can I submit one ticket, leave and return to a verified draft or a clear reason to stop? | The right change reaches review exactly once. Evidence matches the submitted commit, unsafe runs stop, and the maintainer can decide what to do without reading a transcript.                           |
| 2 · Engineering quality | Which practices make the agent a better engineer?                                        | On comparable tasks, independent checks and human review show fewer defects or less rework at an acceptable cost in time and usage.                                                                     |
| 3 · Autonomy            | Which tickets can progress without my individual instruction?                            | Start with an explicitly approved queue. Expand only where delivery is reliable and engineering quality is demonstrated. Blockers, ambiguity and limits still stop work. Humans retain merge authority. |

### How skills and evaluation fit

Keep the definition of a successful delivery stable while making the engineering approach replaceable.

- **Delivery** belongs to the factory. It decides when work can start, what evidence counts and whether to publish.
- **Execution** is how the factory runs the agent and project commands with limited access. Start with [direct Codex execution](docs/sandcastle.md) on the local Mac.
- **Engineering** belongs to the agent. Skills can teach debugging, test design or review. Changing a skill cannot grant permissions, waive a check or change who commits.
- **Evaluation** compares approaches across runs. Keep it internal until there is a reason to use it independently. A single run’s verification decides whether its change may ship for review. It cannot tell us which skill works better.

For example, a debugging skill might help the agent notice a CSV parser drops a physical line number. The factory still replays the regression test against both versions. An evaluation can use a separate case with different line endings to see whether agents consistently handle the underlying problem.

### First engineering comparison

Reuse the [acceptance fixture](acceptance/README.md). Capture a baseline during milestone one. Later, compare ordinary Codex with the same setup plus one selected skill from our own collection, [pstack](https://github.com/cursor/plugins/tree/main/pstack) or [Agent Skills](https://github.com/addyosmani/agent-skills/blob/main/docs/comparison.md). Keep repository instructions, model, effort, budget and factory checks fixed. Reset to the same base and ticket for each attempt, repeat each variant and keep experimental runs away from live publication.

Use independent acceptance cases, including some withheld from the agent, and human assessment of correctness and maintainability. Compare first-pass acceptance before correction, defects, retries, human interventions, elapsed time and usage or cost when known. Count stopped runs and distinguish safe refusals from missed fixes. Adopt a practice only when the improvement holds across representative tasks. A standalone evaluation product can wait.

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

### Future ticket and review systems

Today the checkout identifies a GitHub repository for both issues and PRs. Keep three decisions separate as integrations grow.

| Decision                           | First implementation                                | Possible extension                                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which ticket is eligible?          | GitHub issue, blockers and existing work            | [Jira](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) site and issue key, with explicit project rules for blockers and completion     |
| Where does the change belong?      | Checkout, remote and recorded default-branch commit | Explicit repository and target branch mapping when a project spans repositories                                                                                       |
| Where does the verified commit go? | Linked GitHub draft PR                              | [Gerrit](https://gerrit-review.googlesource.com/Documentation/user-upload.html) work-in-progress change via `refs/for/<branch>`, tracking its Change-Id and patch set |

For a Jira ticket targeting Gerrit, the factory would resolve the ticket and target, check for existing reviews, prepare any required commit metadata before verification and confirm the uploaded revision matches the verified commit. An ambiguous mapping must stop the run. The agent still receives a task and workspace. Defer a general integration API until a second system is needed.

## Roadmap in implementation order

Milestones 1–3 focus on reliable delivery. Engineering comparisons can start after the first controlled trials and inform milestone 4. Milestone 5 introduces autonomy in stages. Visibility and optional integrations support all three phases. Timing depends on observed results.

| Order                          | Deliverable                                                                                                                                                                                                                                                                                                                                                                  | When it is worth moving on                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1 · First                      | [Foreground Bun CLI to draft PR](MILESTONE_1.md)                                                                                                                                                                                                                                                                                                                             | Controlled trials establish a baseline and the maintainer finds the pilot draft useful. |
| 2 · Next                       | Review-ready delivery. Add independent Codex review, bounded fixes, acceptance evidence and CI monitoring. Support browser, simulator or API evidence when relevant.                                                                                                                                                                                                         | The maintainer can judge correctness and remaining risk directly from the PR.           |
| 3 · Daily use                  | Add issue URLs across repositories, public JSON output, a CLI skill, detached execution, status, logs, clarification, resume, a cancel command and explicit follow-up fixes for PR feedback. Introduce durable storage and a local worker when runs need to outlive the terminal.                                                                                            | A restart or quota pause can be recovered without duplicating work.                     |
| 4 · Configurable specialists   | Use repeated comparisons to choose skills and reviewers. Layer global, repository and run settings. Add provider checks, optional human checkpoints and per-role delegation. Try Claude Code review or Antigravity QA only after billing and access checks.                                                                                                                  | A specialist can be swapped without changing issue handling or delivery.                |
| 5 · Multiple projects          | Add concurrency limits, isolated workers, priority and dependency scheduling. Start with explicitly submitted tickets. After repeated safe deliveries and acceptable review outcomes, allow opt-in labels, approved dependency chains and backlog processing within explicit spend and concurrency limits. Provide a stop control. Recheck prerequisites after human merges. | Independent tickets progress safely and blocked work waits.                             |
| 6 · Visibility and improvement | Add a dashboard for runs, waiting decisions, evidence and usage. Track review acceptance, retries, cost and failure patterns. Surface results from earlier comparisons of skills, prompts and harnesses.                                                                                                                                                                     | The dashboard answers recurring questions that are awkward in the CLI.                  |
| 7 · Optional expansion         | Consider alternative trackers and review systems such as Jira and Gerrit, remote or provider-hosted execution, stacked PRs, epic decomposition and MCP for clients without shell access.                                                                                                                                                                                     | Pursue each only for a demonstrated use case.                                           |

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
