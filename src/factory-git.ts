import { runCommand, type CommandOptions } from "./command.ts";

const prefix = [
  "git",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "submodule.recurse=false",
];

/** Only remote transport gets the caller's network credentials. Local operations
 * must never invoke a filter from the user's or repository's Git configuration. */
export async function factoryGit(
  args: string[],
  obstacle: string,
  timeout: number,
  options: CommandOptions,
  stdin?: Uint8Array,
) {
  const remote =
    args[0] === "ls-remote" || args[0] === "fetch" || args[0] === "push";
  const local = { ...options, localOnly: true };
  const overrides: string[] = [];
  if (
    [
      "worktree",
      "switch",
      "status",
      "add",
      "diff",
      "commit",
      "diff-tree",
      "read-tree",
      "checkout-index",
      "merge-tree",
    ].includes(args[0]!)
  ) {
    const keys = await runCommand(
      [...prefix, "config", "--null", "--name-only", "--list"],
      "Cannot inspect Git settings.",
      timeout,
      local,
    );
    const filters = new Set<string>();
    for (const key of keys.split("\0")) {
      // A custom merge driver is a command from configuration; a failing one stops a merge as a conflict.
      const driver = /^merge\.(.*)\.driver$/is.exec(key);
      if (driver && args[0] === "merge-tree") {
        if (!/^[\w.-]+$/.test(driver[1]!))
          throw options.fail("Unsupported Git merge driver name.");
        overrides.push("-c", `merge.${driver[1]}.driver=false`);
      }
      const match = /^filter\.(.*)\.(clean|smudge|process)$/is.exec(key);
      if (!match) continue;
      if (!/^[\w.-]+$/.test(match[1]!))
        throw options.fail("Unsupported Git filter name.");
      filters.add(match[1]!);
    }
    // Require a failure if a path actually needs a driver (e.g. LFS). Silently
    // treating its contents as ordinary blobs could produce an invalid commit.
    for (const name of filters) {
      for (const setting of [
        "process=",
        "clean=",
        "smudge=",
        "required=true",
      ]) {
        overrides.push("-c", `filter.${name}.${setting}`);
      }
    }
    if (args[0] === "commit") {
      const sign = await runCommand(
        [
          ...prefix,
          "config",
          "--bool",
          "--default=false",
          "--get",
          "commit.gpgSign",
        ],
        "Cannot inspect signing settings.",
        timeout,
        local,
      );
      if (sign.trim() !== "false")
        throw options.fail(
          "External Git signing is unsupported in restricted runs.",
        );
      overrides.push("-c", "commit.gpgSign=false");
    }
  }
  return runCommand(
    [...prefix, ...overrides, ...args],
    obstacle,
    timeout,
    remote ? options : local,
    stdin,
  );
}
