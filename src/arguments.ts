import { PREFERENCE_PATTERNS } from "./preferences.ts";

export type Command =
  | { kind: "help" }
  | { kind: "version" }
  | {
      kind: "run";
      issue: number;
      verbose: boolean;
      restart: boolean;
      attribution: boolean;
      model?: string;
      effort?: string;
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
  function addOption(flag: string) {
    const option = flag === "-h" ? "--help" : flag;
    if (options.has(option))
      throw new UsageError(`Option '${flag}' was supplied more than once.`);
    options.add(option);
  }
  let issue: number | undefined;
  const preferences: { model?: string; effort?: string } = {};
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "--model" || flag === "--effort") {
      addOption(flag);
      const value = equals < 0 ? args[index + 1] : arg.slice(equals + 1);
      if (!value || (equals < 0 && value.startsWith("-")))
        throw new UsageError(`Option '${flag}' requires a value.`);
      if (equals < 0) index++;
      const key = flag === "--model" ? "model" : "effort";
      if (!PREFERENCE_PATTERNS[key].test(value))
        throw new UsageError(
          key === "model"
            ? "Invalid --model: use 1–100 letters, digits, '.', '_', ':' or '-', starting with a letter or digit."
            : "Invalid --effort: use 1–20 lowercase letters.",
        );
      preferences[key] = value;
    } else if (
      ["--verbose", "--restart", "--no-attribution", "--help", "-h"].includes(
        arg,
      )
    ) {
      addOption(arg);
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
    ...preferences,
  };
}
