export type Command =
  | { kind: "help" }
  | { kind: "version" }
  | {
      kind: "run";
      issue: number;
      verbose: boolean;
      restart: boolean;
      attribution: boolean;
    };

export class UsageError extends Error {}

export function parseArguments(args: readonly string[]): Command {
  if (args.length === 0) return { kind: "help" };
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))
    return { kind: "help" };
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v"))
    return { kind: "version" };
  if (args[0] !== "run")
    throw new UsageError("Expected 'run <issue-number>', --help or --version.");

  const options = new Set<string>();
  let issue: number | undefined;
  for (const arg of args.slice(1)) {
    if (
      ["--verbose", "--restart", "--no-attribution", "--help", "-h"].includes(
        arg,
      )
    ) {
      const option = arg === "-h" ? "--help" : arg;
      if (options.has(option))
        throw new UsageError(`Option '${arg}' was supplied more than once.`);
      options.add(option);
    } else if (
      arg.startsWith("--") ||
      (arg.startsWith("-") && !/^-\d/.test(arg))
    ) {
      throw new UsageError(
        `Unknown option '${arg}'. See one-piece --help for supported options.`,
      );
    } else {
      if (issue !== undefined)
        throw new UsageError("Supply exactly one issue number.");
      if (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg))) {
        throw new UsageError(
          "Issue number must be a positive, safe integer (for example: one-piece run 42).",
        );
      }
      issue = Number(arg);
    }
  }
  if (options.has("--help")) return { kind: "help" };
  if (issue === undefined)
    throw new UsageError("Missing issue number. Try: one-piece run 42.");
  return {
    kind: "run",
    issue,
    verbose: options.has("--verbose"),
    restart: options.has("--restart"),
    attribution: !options.has("--no-attribution"),
  };
}
