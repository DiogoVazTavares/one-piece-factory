import { checkEligibility, EligibilityError } from "./eligibility";
import { ExistingWorkError, prepareWorkspace, WorkspaceError } from "./workspace";
import { version } from "../package.json";
import { parseArguments, UsageError } from "./arguments";

export const HELP = `One Piece Factory — turn one GitHub issue into a draft pull request.

Usage:
  one-piece run <issue-number> [--verbose] [--restart] [--no-attribution]
  one-piece --help
  one-piece --version

Submit a positive issue number from the target Git checkout, for example:
  one-piece run 42

Options:
  --verbose         Show detailed, sanitized execution events.
  --restart         Start fresh after an unsuccessful run, preserving prior work.
  --no-attribution  Omit the factory name and run ID from the PR footer.
  -h, --help        Show this help (also available after run).
  -v, --version     Show the installed version.

Runs stay in the foreground. Ctrl+C cancels a run; the planned runner will
stop its processes and save the outcome and any unsuccessful work.

This release checks eligibility and prepares an isolated worktree with a run
record under ~/.one-piece (or ONE_PIECE_HOME). The agent, restart, attribution
and cancellation handling will arrive with the runner.
`;

export async function main(args: readonly string[]): Promise<number> {
  try {
    const command = parseArguments(args);
    switch (command.kind) {
      case "help": console.log(HELP); return 0;
      case "version": console.log(version); return 0;
      case "run": {
        const issue = await checkEligibility(command.issue);
        console.log(`Eligible: ${issue.url} — ${issue.title}`);
        const run = await prepareWorkspace(issue);
        console.log(`Run ${run.runId}: workspace ${run.workspace.path}`);
        console.log(`Base: ${run.base!.remote}/${run.base!.branch} at ${run.base!.commit}`);
        console.error("Agent execution is not implemented yet. The workspace is preserved; resubmitting reports it as existing work.");
        return 1;
      }
    }
  } catch (error) {
    if (error instanceof EligibilityError) {
      console.error(`Cannot start: ${error.message} No work was started.`);
      return 1;
    }
    if (error instanceof ExistingWorkError) {
      console.error(`${error.message} No new work was started.`);
      return 1;
    }
    if (error instanceof WorkspaceError) {
      const record = error.runId ? ` Run ${error.runId} stopped; record: ${error.recordPath}.` : " No work was started.";
      console.error(`Cannot prepare the workspace: ${error.message}${record}`);
      return 1;
    }
    if (!(error instanceof UsageError)) throw error;
    console.error(`Error: ${error.message}\n\n${HELP}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
