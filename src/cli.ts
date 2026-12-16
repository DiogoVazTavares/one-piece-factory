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

This release provides CLI validation only. Run execution, restart, attribution
and cancellation handling will arrive with the runner; no external work starts.
`;

export function main(args: readonly string[]): number {
  try {
    const command = parseArguments(args);
    switch (command.kind) {
      case "help": console.log(HELP); return 0;
      case "version": console.log(version); return 0;
      case "run":
        console.error(`Issue #${command.issue}: run execution is not implemented yet. No work was started.`);
        return 1;
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`Error: ${error.message}\n\n${HELP}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(Bun.argv.slice(2));
