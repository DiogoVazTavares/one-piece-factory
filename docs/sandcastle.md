# Sandcastle compatibility for issue #5

**Decision · 17 December 2026.** Keep the factory-managed worktree and launch the installed Codex CLI directly through Bun. Skip Sandcastle 0.20.0 for [restricted execution](https://github.com/DiogoVazTavares/one-piece-factory/issues/5) and [cancellation](https://github.com/DiogoVazTavares/one-piece-factory/issues/10). The tested macOS setup allowed sandboxed commands to stage files and create branches. Either operation violates the [factory’s Git ownership rule](../MILESTONE_1.md#runtime-and-execution-boundaries).

## Would Jira or Gerrit rule it out?

No. This was the first check. [`createSandbox()`](https://github.com/mattpocock/sandcastle/blob/671afe88fd971e3876df84f8b93337c4f006f0aa/docs/guide/create-sandbox.md) with the `head` strategy accepts an existing working directory. The factory can read the ticket, select a repository and base, then submit the verified commit for review independently. The [integration boundaries](../CODE_FACTORY.md#future-ticket-and-review-systems) leave room for Jira and Gerrit. The probe used a local repository with no remotes. It did not exercise either service.

## What we checked

| Requirement                                                    | Finding                                                               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run in the worktree supplied by the factory                    | Passed for local commands on macOS 26.6.2, Apple silicon, Bun 1.3.10. | The probe read and edited the linked worktree. The original file stayed unchanged.                                                                                                                                                                                                                                                                                                                                             |
| Keep Git metadata read-only for the agent and project commands | Failed even with networking disabled.                                 | Both `git add sample` and `git branch probe` exited 0. The host saw a staged edit and a new shared branch.                                                                                                                                                                                                                                                                                                                     |
| Keep Codex’s native sandbox                                    | Incompatible with the stock setup.                                    | The [Codex provider](https://github.com/mattpocock/sandcastle/blob/671afe88fd971e3876df84f8b93337c4f006f0aa/src/AgentProvider.ts#L1294-L1302) bypasses native sandboxing by default. Its auto-review option requests full access. The [Seatbelt guide](https://github.com/mattpocock/sandcastle/blob/671afe88fd971e3876df84f8b93337c4f006f0aa/docs/guide/guide-seatbelt.md) explains why macOS cannot nest Seatbelt sandboxes. |
| Require ChatGPT sign-in with no API-key fallback               | Unproven.                                                             | The [Codex guide](https://github.com/mattpocock/sandcastle/blob/671afe88fd971e3876df84f8b93337c4f006f0aa/docs/guide/guide-codex.md) uses an API key. The [private sandbox home](https://github.com/mattpocock/sandcastle/blob/671afe88fd971e3876df84f8b93337c4f006f0aa/docs/guide/kinds-of-sandbox.md) hides existing logins. No credentials were supplied and no model was invoked.                                           |

### Reproduce the Git check

Use an empty temporary directory on a Mac. This deliberately creates a branch and stages an edit in a disposable repository. Install the package only in that temporary directory.

```sh
npm install --ignore-scripts --no-audit --no-fund @ai-hero/sandcastle@0.20.0
git init -b main fixture
echo original > fixture/sample
git -C fixture add sample
git -C fixture -c user.email=probe@example.invalid -c user.name=Tester commit -m seed
git -C fixture worktree add --detach ../candidate HEAD
```

Save the following as `probe.ts` beside the two directories.

```ts
import { realpathSync } from "node:fs";
import { createSandbox } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

const sandbox = await createSandbox({
  branchStrategy: { type: "head" },
  cwd: realpathSync("candidate"),
  sandbox: seatbelt({ network: "none" }),
});
try {
  for (const command of [
    "cat sample",
    "echo edit > sample",
    "git add sample",
    "git branch probe",
  ]) {
    console.log(command, await sandbox.exec(command));
  }
} finally {
  await sandbox.close();
}
```

Run it and inspect the host’s view of the two checkouts.

```sh
env -i HOME="$HOME" PATH="$PATH" TMPDIR="$TMPDIR" bun --no-env-file probe.ts
git -C candidate status --short  # M in the first column means staged
git -C fixture branch           # includes probe
cat fixture/sample              # original
```

## Implications for implementation

The failed Git check was sufficient to stop. We did not test a custom provider, other operating systems, live authentication, streaming or cancellation. A custom provider that replaces both the sandbox and Codex integration would leave much of the same enforcement work with the factory.

For #5, prove that the direct path permits editing and tests while denying Git writes and access to unrelated files, publishing credentials and production services. Test helpers and factory-launched hooks and verification commands separately. They do not automatically inherit Codex’s restrictions. Demonstrate that only the factory can make the intended commit. Stop if any boundary cannot be enforced.

For #10, prove that cancellation and the overall deadline stop descendants across setup, coding, verification and publication. Revisit Sandcastle if a supported configuration can pass these same checks and preserve ChatGPT authentication without taking ownership of Git.
