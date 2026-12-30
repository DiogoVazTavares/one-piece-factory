// Checkout fixtures shared by the Bun and Node test runners: a local bare repository stands in
// for GitHub, reached through an SSH stand-in, and the checkout holds staged, unstaged,
// untracked and environment-file content that must survive every test.
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EligibleIssue } from "../src/eligibility.ts";

export const url = "https://github.com/example/project";

/** Runs Git without the caller's repository overrides or hooks. */
export async function git(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  const { stdout } = await promisify(execFile)(
    "git",
    ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env, maxBuffer: Infinity },
  );
  return stdout.trim();
}

export async function commit(
  cwd: string,
  file: string,
  content: string,
  message: string,
) {
  await writeFile(join(cwd, file), content);
  await git(cwd, "add", file);
  await git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * Everything a maintainer could lose: files, index, HEAD, branches, refs and stashes. Factory
 * refs, and branches the factory created for a run (and their remote-tracking refs once pushed),
 * are shared with the checkout and excluded.
 */
export async function checkoutState(
  checkout: string,
  factoryBranches: string[] = [],
) {
  const files: Record<string, string> = {};
  const walk = async (directory: string, prefix = "") => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else files[`${prefix}${entry.name}`] = await readFile(path, "utf8");
    }
  };
  await walk(checkout);
  return {
    files,
    head: await git(checkout, "symbolic-ref", "HEAD"),
    index: await git(checkout, "ls-files", "--stage"),
    status: await git(
      checkout,
      "status",
      "--porcelain=v2",
      "--untracked-files=all",
    ),
    refs: (
      await git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")
    )
      .split("\n")
      .filter(
        (line) =>
          !line.startsWith("refs/one-piece/") &&
          !factoryBranches.some(
            (branch) =>
              line.startsWith(`refs/heads/${branch} `) ||
              line.startsWith(`refs/remotes/origin/${branch} `),
          ),
      )
      .join("\n"),
    stash: await git(checkout, "stash", "list"),
    config: await readFile(join(checkout, ".git", "config"), "utf8"),
  };
}

export const eligible: EligibleIssue = {
  repository: { host: "github.com", nameWithOwner: "example/project", url },
  number: 42,
  url: `${url}/issues/42`,
  title: "A feature",
  snapshot: {
    number: 42,
    title: "A feature",
    body: null,
    state: "open",
    url: `${url}/issues/42`,
    labels: [],
    author: null,
    createdAt: null,
    updatedAt: null,
    dependencies: [],
    readAt: new Date(0).toISOString(),
  },
};

export type FixtureOptions = {
  /** Files committed on the remote default branch. */
  files?: Record<string, string>;
  /** Committed files marked executable, such as hooks. */
  executables?: string[];
  /** Git configuration set in the checkout, shared with the workspace. */
  config?: Record<string, string>;
  /** Extra branches on the remote, at the base commit. */
  branches?: string[];
};

/** A dirty checkout on another branch whose origin, reached through an SSH stand-in, holds `files`. */
export async function checkoutFixture(
  parent: string,
  options: FixtureOptions = {},
) {
  const files = options.files ?? { "app.txt": "version 1\n" };
  const root = await mkdtemp(join(parent, "case-"));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  const home = join(root, "factory");
  const bin = join(root, "bin");
  await mkdir(bin);
  await git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(root, "init", "--quiet", "--initial-branch=main", seed);
  await git(seed, "config", "user.name", "Fixture");
  await git(seed, "config", "user.email", "fixture@example.test");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(seed, name, ".."), { recursive: true });
    await writeFile(join(seed, name), content);
  }
  for (const name of options.executables ?? [])
    await chmod(join(seed, name), 0o755);
  await git(seed, "add", "--all");
  await git(seed, "commit", "--quiet", "-m", "initial");
  await git(seed, "push", "--quiet", remote, "main");
  for (const branch of options.branches ?? [])
    await git(seed, "push", "--quiet", remote, `main:${branch}`);
  await git(root, "clone", "--quiet", remote, checkout);
  await git(checkout, "config", "user.name", "Fixture");
  await git(checkout, "config", "user.email", "fixture@example.test");
  const ssh = join(bin, "ssh");
  // Fetches use upload-pack; pushes, which publication makes, use receive-pack.
  await writeFile(
    ssh,
    '#!/bin/sh\ncase "$*" in *git-receive-pack*) service=receive-pack;; *) service=upload-pack;; esac\nexec git "$service" "$(dirname "$0")/../remote.git"\n',
  );
  await chmod(ssh, 0o755);
  await git(checkout, "config", "core.sshCommand", `"${ssh}"`);
  await git(
    checkout,
    "remote",
    "set-url",
    "origin",
    "git@github.com:example/project.git",
  );
  for (const [key, value] of Object.entries(options.config ?? {}))
    await git(checkout, "config", key, value);
  await git(checkout, "switch", "--quiet", "-c", "local-work");
  await commit(checkout, "local.txt", "committed locally\n", "local work");
  await writeFile(join(checkout, "local.txt"), "staged\n");
  await git(checkout, "add", "local.txt");
  await writeFile(join(checkout, "local.txt"), "unstaged\n");
  await writeFile(join(checkout, "untracked.txt"), "keep me\n");
  await writeFile(join(checkout, ".env"), "PRIVATE_ENV_MARKER=1\n");
  return { root, remote, seed, checkout, home, bin };
}
