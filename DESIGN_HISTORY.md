# One Piece Factory — how we got here

16 December 2026 · Edited record of the founding conversation

Read [the current design](CODE_FACTORY.md) to understand what to build next. Read this document when a decision seems arbitrary, when an old idea becomes relevant, or when picking up the conversation with a new agent. It preserves the questions, illustrative examples and changes of direction. It omits private account details and conversational repetition. No prototype or paid model trial took place during this discussion.

## 1. The original problem was managing projects

The maintainer had several personal projects on GitHub and more tickets than time to supervise. Some tickets block others. Choosing the next piece of work was only part of the overhead. Even after choosing, someone had to explain the issue, watch an agent, notice missing tests, ask for a review, feed findings back and determine whether the result was actually usable.

The desired interaction was simple. Pick one issue. Leave. Come back to a PR worth reviewing. The human still owns product decisions, review and merge. The factory should also know when to stop without a PR.

| Outcome          | What the maintainer should learn                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Ready for review | What changed, why it satisfies the ticket, what was exercised and what still deserves attention |
| Needs input      | The smallest concrete decision that would let work continue, along with relevant evidence       |
| Unable to finish | What was attempted, what failed, where the work is and whether it can be resumed                |

A blocked ticket is a useful result in its own right. The maintainer submitted that particular ticket. Starting its prerequisites would change the scope of the request.

## 2. The first design put the process in code

The first sketch had a scheduler, a persistent orchestrator, a database and isolated workers. A scheduler would choose eligible tickets based on dependency order, priority and available capacity. An orchestrator would own retries and transitions. Each worker would have a branch, a checkout and access to specialists.

The proposed lifecycle was queue → check dependencies → triage → plan → implement → validate → review → QA → CI → human review. Failures sent the work back for corrections. A question suspended the run. The assistant initially suggested opening a draft early to overlap CI with review.

Each stage expressed a legitimate concern. We kept those concerns even as the fixed sequence fell away.

| Concern        | What good work looks like                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Triage         | Read relevant code. Check whether the feature already exists, the request fits one change and the expected behavior can be demonstrated.                      |
| Planning       | Identify existing conventions, likely changes, exclusions, assumptions, risks and a way to test the result. A tiny change may need only a sentence.           |
| Implementation | Work away from the original checkout, write the relevant tests and keep unrelated edits out of the diff.                                                      |
| Validation     | Run actual commands and preserve exit status. Distinguish failures already present on the base branch from new regressions.                                   |
| Review         | Give a fresh reader the original issue and diff. Ask for concrete findings with severity, location and an explanation of the failure.                         |
| QA             | Exercise the feature as a user or API consumer would. Derive scenarios from the issue so QA can catch a mistaken interpretation shared by the code and tests. |
| Delivery       | Connect acceptance criteria to evidence, explain remaining risks, and leave the merge decision to a human.                                                    |

An account-deletion example exposed the differences. Whether deletion should be reversible is a product question. A reviewer might discover that active sessions survive deletion. QA could use a second signed-in client to demonstrate the bug. A green build alone would answer none of those questions.

The ideal PR would include the decision on recovery, the test results, a short description of the session fix and any migration risks. The proposed 30-day recovery period in the example was fictional. The factory has no authority to invent such a policy.

## 3. Dependencies change what “finished” means

Consider the example backlog from the conversation.

```text
#10 Database schema ─┬─ #11 User API ─┐
                     └─ #12 Auth API ─┴─ #13 Login screen ── #14 Onboarding

#15 Improve landing page    (independent)
```

With a future approved backlog, #10 and #15 could run first. Once the schema is merged, #11 and #12 could run concurrently. #13 needs both changes available on its base. Merely opening the prerequisite PRs leaves that base unchanged.

Three operating modes came out of this example.

1. **Explicit submission.** If the maintainer submits #13 now, report #11 and #12 and stop. Even #15 must wait for its own request.
2. **Approved dependency chain.** A future explicit request could authorize prerequisites too, with pauses for merges.
3. **Approved backlog.** A future label or queue could authorize independent work without a message per ticket.

Only the first mode belongs in the initial release. GitHub’s [native issue dependencies](https://docs.github.com/en/rest/issues/issue-dependencies) are the preferred source. A later scheduler must account for inaccessible blockers, cycles and issues closed without the required code landing. Stacked PRs introduce additional branch coordination and were deferred.

## 4. Choosing where to interact

The assistant initially proposed GitHub as a remote control. Someone on a phone could comment `/factory run` on a CSV export issue. A local worker could poll GitHub, keep one progress comment updated, ask a question and eventually link the PR. Other proposed commands included plan, pause, resume, retry, cancel and fix.

The maintainer explicitly declined that interface after the walkthrough. Preserve the useful interactions in the CLI. Keep GitHub as the ticket source, CI host and PR destination. A future opt-in label would authorize work and would not require a bot conversation.

The CSV example also illustrates when to avoid asking a question. If the issue already says “all matching transactions,” pagination alone is no reason to ask whether only the visible page should be exported. Look for an answer in the ticket and repository first. Ask when plausible choices would materially change the product.

The preferred workflow is one global installation. Inside a checkout, the Git remote determines the repository and a number identifies the issue. An issue URL could later work outside the checkout. The name One Piece Factory was chosen. The maintainer rejected the initial acronym and chose `one-piece`, so the proposed invocation is `one-piece run 42`.

T3 Code, Codex or Claude Code could invoke the same CLI from a conversation. A short skill could explain the commands. Compact JSON status and targeted log requests would let an agent fetch details on demand. A dashboard becomes useful when several projects compete for attention. MCP remains optional for clients without shell access. No token-efficiency advantage was established for either interface.

## 5. The turning point — how much should the model decide?

The maintainer challenged two proposals together. Why maintain a registry of mobile, backend and web projects if an agent can inspect a repository? And why encode a development recipe if a stronger model could devise a better approach from the issue?

The original configuration would have listed installation commands, test scripts, project paths, browser URLs and QA tools. A monorepo might have needed entries for a React Native app, a web frontend and an API. That duplicated information already available in package scripts, CI, existing tests and repository instructions. It also created onboarding work for every personal project.

We considered four levels of control.

| Design                                            | Benefit                                                          | What made us hesitate                                            |
| ------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| Fixed sequence                                    | Predictable and easy to explain                                  | A typo pays the cost of a feature pipeline.                      |
| Named recipes for bugs, features and refactors    | Each category gets a better default                              | Someone must maintain the recipes and classify mixed changes.    |
| Generated task graph                              | The model chooses stages and parallelism                         | The factory still has to execute and recover an arbitrary graph. |
| A goal, available tools and delivery requirements | Better agents can change how they work without a factory release | Success needs credible evidence and bounded execution.           |

The fourth approach became the preferred direction. A typo might need a diff inspection. An intermittent bug might need reproduction, a diagnosis and a regression test. A mobile and backend feature might benefit from first agreeing on an API contract, then dividing work and testing the integrated result. These are possible paths an agent might choose.

The factory retains authority over scope, credentials, duplicate work, deadlines, cancellation, publication and the human merge boundary. A result can say “verified” while the test process exited unsuccessfully. Whenever the factory can check a claim directly, it should.

## 6. What remains configurable

The maintainer wants the freedom to select a different agent for planning, implementation, review and QA. Start with Codex in every role that exists. A role is a responsibility. It need not become a separate process or a required step.

The proposed order is global preferences, repository preferences, then an explicit run override. For example, a global Codex reviewer could be replaced in one repository by a Claude Code reviewer. A one-off override could help compare outcomes. This was an illustration, not a commitment to a configuration format.

Useful knobs include the harness, model, effort, instructions, skills and tool permissions. Skills for debugging, TDD, code review, domain modeling, design and Playwright can carry engineering knowledge. Repository configuration should be optional. Local security and spending limits remain authoritative.

The initial discussion floated three fix rounds, a one-hour deadline, one concurrent ticket per repository and three overall. Those numbers were suggestions. Set limits from observed runs. A repeated finding, a quota failure and an unanswered product question each call for different handling.

## 7. Who manages specialists?

Native delegation lets the lead harness choose helpers and manage context. Factory-managed delegation lets a fresh process use another provider, a different permission profile or independent evidence. The hybrid proposal was to use native helpers for ordinary investigation and ask the factory for a specialist when independence matters.

A fresh reviewer should see the requirements and exact changes without inheriting the implementer’s reasoning. A separate conversation gives context independence. It does not by itself restrict filesystem access. Enforce permissions separately. If a fix changes the reviewed commit, repeat affected checks before declaring it ready.

The first milestone deliberately tests the simpler case of a single lead session. Independent review is the next major improvement. A future comparison could run comparable issues with and without specialists, recording human interventions, missed requirements, duration and usage.

Early ideas for durable artifacts included an issue snapshot, plan, implementation summary, validation reports, review rounds, QA evidence and final summary. Start with only what helps a human evaluate or recover a run. Keep raw logs, credentials and private screenshots out of public commits.

## 8. Why the provider research mattered

Local execution means files, commands, simulators and browsers are on the Mac. Model inference still uses a provider. The factory is a CLI. A harness such as Codex manages the model conversation, context, tools and skills. An SDK or protocol lets the factory operate that harness.

| Investigated option                                                                                                  | Useful finding                                                                                           | Revisit when                                                  |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [Codex CLI](https://developers.openai.com/codex/noninteractive) and [SDK](https://developers.openai.com/codex/sdk)   | Headless runs, structured results and continuing sessions cover the initial experiment.                  | Choose the smallest way to collect a usable result.           |
| [Codex App Server](https://developers.openai.com/codex/app-server)                                                   | Local protocol inspection found operations for steering, interruption, approvals and user input.         | A live session needs interaction beyond a foreground command. |
| [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/subagents)                                          | Programmable specialist definitions and tool selection make it a candidate for review.                   | A second harness would improve independent review.            |
| [Antigravity CLI](https://antigravity.google/docs/cli/headless/) and [ACP](https://antigravity.google/docs/cli/acp/) | The local ACP handshake advertised session recovery and forking. Unattended browser QA remains unproven. | A real QA case justifies another integration.                 |

ACP lets a client drive a coding agent. MCP lets an agent access tools. A single ACP client for all providers sounded appealing, but we had not established equivalent support for billing checks, approvals, subagent visibility and structured results. T3’s different choices per provider offered a practical counterexample.

The billing question came before any proof of concept. An SDK can operate a signed-in local harness. Its name alone tells us little about the bill. Plan entitlements, enterprise charges, environment overrides and optional paid overages all matter. The proposed policy is to check the effective account, prevent silent API fallback and pause on quota exhaustion. See the [billing references](CODE_FACTORY.md#authentication-and-cost) before testing.

## 9. What the T3 investigation changed

We traced [T3 Code at the researched revision](https://github.com/pingdotgg/t3code/tree/0e60a16384eb216140e1bcf094803f632fe53ed7) to see how a real application uses local subscriptions. Its Codex integration uses App Server, Claude uses the Agent SDK and Antigravity uses ACP. Its internal protocol packages are technically extractable, but depend on Effect. The maintainer chose plain TypeScript and deliberately deferred that complexity.

Keep these lessons for the failure that makes each worthwhile.

| When this happens                                      | Idea to borrow                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| A process dies after submitting a turn or opening a PR | Record intent first. Check the provider session or existing PR before repeating the action.     |
| One issue needs multiple sessions                      | Give the run its own identity and store provider session IDs underneath it.                     |
| Resuming changes permissions or behavior               | Recheck permissions before loading a session. Capture the effective configuration for each run. |
| A provider update breaks event decoding                | Generate types against the installed version. Test unknown events and process exits.            |
| Testing recovery consumes too much quota               | Replay sanitized protocol interactions, including failure, cancellation and clarification.      |

The [short design document](CODE_FACTORY.md#t3-code-as-a-reference) links the implementation examples. No T3 source was incorporated into the project.

## 10. Why the first release shrank

By the end, we had designed enough infrastructure to obscure the question that started the project. Can the maintainer hand over one real ticket and come back to a useful change?

The proposed first proof of concept is milestone one itself. One command, one trusted checkout, one issue, one isolated worktree, one Codex session and one draft PR if the checks pass. The initial five trials grew into the [milestone-one acceptance trials](MILESTONE_1.md#acceptance-trials). A draft preserves the distinction between an experimental result and a fully reviewed delivery.

The larger vision remains. First improve review and QA. Then add recovery and CLI controls, configurable specialists, multiple concurrent projects and approved backlog processing. A dashboard could later surface questions, failures, review queues, repeated findings and usage trends. Consider cloud execution, stacked PRs or automated epic breakdown only when someone needs them.

## 11. 16 December 2026 — the first milestone and Bun

The maintainer accepted a draft PR with local verification and Codex self-review as the first handoff. Independent review and waiting for CI belong in milestone two. Walking through a hypothetical CSV export bug exposed a gap in checking only the final code. A weak regression test could pass on both versions. The factory will replay the test against the original code, check the reason for failure and confirm the fix independently. Other issue types use evidence suited to the requested behavior.

The maintainer chose a disposable GitHub repository for controlled trials, followed by a [Revolut CSV import issue in `budget`](MILESTONE_1.md#budget-pilot). Its branch checks reject the proposed `factory/42` name. Codex will discover repository conventions and skills for branches, commit messages and PRs. The factory will track work by repository and issue number. The PR attribution footer can be disabled.

The first version allows one correction in the same Codex session within a 60-minute deadline. An explicit restart preserves previous work. The T3 Code walkthrough raised the cost of sending verbose logs into a conversation. Keep concise live progress and optional verbose output now. Public JSON output, a CLI skill, detached execution and resume remain in milestone three.

The maintainer chose **strict TypeScript on Bun** before implementation began. Bun combines the runtime, package manager and test runner, and its subprocess API fits the CLI. A local check with Bun 1.3.10 launched Git, `gh` and Codex for version queries, streamed sample output, captured a nonzero exit and terminated a single child process. Full process-tree cancellation and credential isolation still need integration tests. Reconsider Node.js if compatibility or process management becomes a demonstrated obstacle. Target repositories continue to use their existing tools.

Follow the [implementation plan](MILESTONE_1.md#implementation-plan) when work begins. Keep the current design concise and append a dated note here whenever a decision changes, including what prompted the change and which alternative remains worth reconsidering.

## 12. 17 December 2026 — who commits and who verifies

The [responsibility guide](RESPONSIBILITIES.html) treats the coding tools and underlying model as one agent. The factory hands the agent an issue and a restricted workspace. The agent returns edits, tests and proposed Git details. The factory owns Git writes, including local commits. This changes the earlier plan for Codex to commit and keeps the agent from needing write access to shared Git metadata.

We considered trusting the agent’s account of the original failure and independently checking only the fix. In the CSV example a test using an ordinary file would pass on both versions. We kept independent verification on both sides. The agent describes the failure it expects and diagnoses surprises. The factory observes the same test on the original and fixed code and withholds publication if the result is inconclusive. A separate code reviewer remains a later milestone.

## 13. 17 December 2026 — delivery, engineering quality and autonomy

The maintainer has more tickets across projects than time to supervise them. Collections such as [pstack](https://github.com/cursor/plugins/tree/main/pstack) and [Agent Skills](https://github.com/addyosmani/agent-skills/blob/main/docs/comparison.md) raised a fair question. If a skill can guide an agent from a bug report through review, why build a CLI?

A skill can help the agent write a better regression test. The maintainer still needs to know which commit was checked, whether the test failed for the expected reason on the original code and whether a previous attempt already opened a PR. We chose the combination of a small delivery CLI and replaceable engineering guidance. A skills-only run remains a useful comparison. It need not delay the first draft PR.

The [three phases](CODE_FACTORY.md#three-phases) separate saving attention on a chosen ticket, improving the quality of solutions and eventually delegating ticket selection. Keep the existing CLI, fixture, eligibility checks and worktree plan. Collect baseline observations during the trials, then use the fixture to compare methods. Extract a separate evaluation project only if other workflows need it. Autonomy depends on both reliable delivery and demonstrated quality.

## 14. 17 December 2026 — how much execution infrastructure to reuse

Sandcastle could take over parts of workspace management, agent execution and cancellation. Future Jira and Gerrit support left that option open because the factory can supply a checkout and handle ticket lookup and publication itself. The [local compatibility test](docs/sandcastle.md) found a different obstacle. Sandboxed commands could change the worktree index and create a shared branch. Keep the factory’s worktree, use the installed Codex CLI directly and test the required boundaries before enabling execution.

## 15. 18 December 2026 — enforcing the execution boundaries

Issue #5 tested the direct Codex path on macOS with Codex CLI 0.178. A named permission profile, passed as configuration overrides, made the worktree and a private home writable and left Git metadata read-only. `git switch`, `add`, `commit`, `stash`, `tag` and `push` all failed inside the sandbox. The same profile drives `codex sandbox`, so repository hooks and later verification commands launched by the factory get identical limits. A hook can no longer escape just because the factory started it.

Denying the entire home directory broke Git path resolution. Listing private files at startup left later files readable, and the shared Git directory exposed local configuration. We switched to Codex’s minimal read profile with explicit toolchain allowances and a separate, read-only Git view. The view holds the base commit and, for hooks, the proposed tree and branch. A separate denial keeps shared temporary storage out of reach.

Network access goes through Codex's proxy with a registry allowlist instead of being disabled. Dependency setup needs it, and the proxy also blocked direct connections in our probes. Web search runs through Codex itself. A live session on the ChatGPT plan installed a package, searched the web, fixed a bug and ran tests. Its Git writes failed, and the factory created the commit.

## 16. 18 December 2026 — handing the issue to Codex

Issue #6 connected the runner to `one-piece run`. The brief states the goal, the boundaries and the deadline, and leaves the engineering approach to Codex. It quotes the issue, discussion and resolved dependencies between random markers. The CSV fixture records the maintainer's column selection on a closed blocker. The factory reads that discussion too and stops if requirements are unreadable or exceed the brief budget. The agent's Git view holds only the base commit, so the brief lists existing branch names. The factory still checks for collisions before creating the branch.

The handoff grew to carry what verification and publication need: proposed checks, the regression test and its expected failure, test-only files, evidence, a self-review, risks and PR content. The factory validates them before touching Git. The CLI keeps the agent's report under its own heading so it is not mistaken for observed results. A question gets its own `needs-clarification` state rather than `failed`, because asking is the correct outcome for an ambiguous issue. Restart and resume will decide how to continue from it.

Progress uses only events Codex already emits. We considered asking the model for periodic summaries and declined: they cost usage, can drift from what happened and would expose session text. A terminal gets one status line and captured output gets plain lines. Verbose mode prints the sanitized events already stored in the run.

Native helpers stay enabled because they run inside the session's process and permission profile. We bounded them to four threads at depth one. In a live run on gpt-6.1-terra at low effort, the model declined to probe Git writes from a helper because the brief forbids them. Codex's session records were better evidence anyway: the helper ran at depth one with the lead session's approval policy, sandbox and permission profile. The live test now checks those records instead of relying on the model to misbehave.

## 17. 18 December 2026 — stopping a run cleanly

Issue #10 made Ctrl+C, the deadline and quota exhaustion one path. The deadline now runs from submission, so eligibility checks count against it. A run supervisor starts every subprocess in its own session and, on a stop, freezes each tree with `SIGSTOP` before killing it. Killing the process group alone was not enough: a grandchild that calls `setsid` leaves the group, and a tree that keeps forking can outrun a single kill. Walking parent links also misses children already adopted by launchd. The supervisor now tracks original parent identities and inherited output sockets, and bounds the wait for stalled pipes. See the [cleanup limits](docs/execution-policy.md#process-cleanup-limits). Native helpers are threads of the Codex process, so they stop with it.

Quota exhaustion stops the session on the first matching event instead of waiting for Codex to retry, and never falls back to an API key. The run record names what stopped the run and lists remote actions that started but were not confirmed. No stage performs remote writes yet; publication in #9 will report through that list. We considered reusing Sandcastle's cancellation and kept the factory's own supervisor, since the factory already launches Codex directly ([entry 14](#14-17-december-2026--how-much-execution-infrastructure-to-reuse)).

## 18. 18 December 2026 — restarting unsuccessful runs

Issue #11 made `--restart` work. A restart needs to know whether the latest run is still going. Run records alone cannot say: a killed process leaves its run `ready` forever, and a committed candidate awaiting verification stays `ready` too. Each run now records the process carrying it. A live process with the same start time means active. A stopped process, or a reused process ID with a different start time, means the run stopped unsuccessfully, even if the record says otherwise. If process inspection fails or times out, we check the PID again. Unless it is gone, the 60-minute deadline plus five minutes of grace decides. We considered a heartbeat file and a lock held by the process. A heartbeat needs a writer running beside Codex. Bun offers no portable advisory lock. Cancellation from #10 records interrupted outcomes directly; the liveness check remains the fallback for a killed process.

The issue's claim stays immutable. Each restart adds an exclusive marker naming the next attempt, created with the same `link()` step as the claim. Each marker allows one successor. A delayed request could otherwise follow a faster request that already failed. The CLI records the submission time before contacting GitHub and refuses to restart an attempt updated at or after that time. A tie within one millisecond conservatively requires resubmission. We considered rewriting the claim under a lock. That leaves stale locks after a crash and loses the history the markers keep. A restart that fails before its worktree exists withdraws its marker, like a first submission withdraws its claim. The earlier run saves its failure only after withdrawing, and a restart rereads the marker after reading that failure, so the two cannot both proceed.

Eligibility runs again before every restart, so an open PR from an earlier attempt stops it. Earlier branches are never reused. The brief names them and asks for another compliant name. When the conventions allow none, the agent proposes the conventional name and the factory reports the collision.
