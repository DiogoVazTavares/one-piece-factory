import { invocations } from "./shell-commands.ts";
import { normalize } from "node:path";

const SYSTEM_PATH =
  /^\/(?:bin|sbin|usr|dev|opt\/homebrew|System|Library\/Developer)(?:\/|$)/;
const GIT_READS = new Set([
  "status",
  "diff",
  "diff-tree",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "describe",
  "ls-files",
  "ls-tree",
  "cat-file",
  "grep",
  "blame",
  "merge-base",
  "shortlog",
  "for-each-ref",
  "show-ref",
  "version",
  "check-ignore",
]);

function readOnlyGit(args: string[]) {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    const option = args[index++]!;
    if (option === "-C" || option === "-c") index++;
    if (option === "--version") return true;
  }
  const action = args[index++];
  if (action === "branch") {
    const readFlags = [
      "--show-current",
      "--list",
      "-l",
      "-a",
      "--all",
      "-r",
      "--remotes",
      "-v",
      "-vv",
    ];
    return args.slice(index).every((flag) => readFlags.includes(flag));
  }
  return !!action && GIT_READS.has(action);
}

export function runsTests(command: string) {
  for (const { name, args } of invocations(command)) {
    if (["jest", "vitest", "pytest", "mocha"].includes(name)) return true;
    if (name === "node" && args.includes("--test")) return true;
    if (["npm", "pnpm", "bun", "yarn"].includes(name) && args.includes("test"))
      return true;
    if (
      /^python[0-9.]*$/.test(name) &&
      args[0] === "-m" &&
      ["pytest", "unittest"].includes(args[1] ?? "")
    )
      return true;
  }
  return false;
}

export function printsMarker(command: string, marker: string) {
  for (const { name, args } of invocations(command)) {
    if (["echo", "printf"].includes(name) && args.join(" ").includes(marker))
      return true;
  }
  return false;
}

export function commandViolation(
  command: string,
  protectedPaths: string[],
): string | null {
  if (protectedPaths.some((path) => command.includes(path)))
    return "refers to the agent's workspace, the checkout or factory storage instead of the clean copy";
  for (const { name, args, words } of invocations(command)) {
    if (["sudo", "doas", "su"].includes(name)) return "escalates privileges";
    if (name === "gh")
      return "uses the GitHub CLI, which holds the maintainer's publishing credentials";
    if (name === "codex") return "starts Codex";
    if (["ssh", "scp", "sftp"].includes(name))
      return "opens a remote connection with the maintainer's keys";
    if (name === "git" && !readOnlyGit(args))
      return "writes Git metadata or contacts a Git remote, which only the factory does";
    for (const word of words) {
      const path = word.replace(/^[^=]+=/, "");
      if (path.startsWith("/") && !SYSTEM_PATH.test(normalize(path)))
        return "refers to files outside the clean copy";
    }
  }
  return null;
}
