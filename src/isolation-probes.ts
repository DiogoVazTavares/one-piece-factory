import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { runCommand } from "./command.ts";
import { factoryGit } from "./factory-git.ts";
import {
  IsolationError,
  runRestricted,
  type ExecutionPolicy,
} from "./execution-policy.ts";
import {
  canonical,
  factoryHome,
  runPaths,
  type ReadyRun,
} from "./run-store.ts";

async function gitDirectories(workspace: string) {
  const output = await runCommand(
    [
      "git",
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ],
    "Cannot read the workspace Git directories.",
    30_000,
    {
      cwd: workspace,
      localOnly: true,
      env: { LC_ALL: "C" },
      fail: (message) => new IsolationError(message),
      classify: () => undefined,
    },
  );
  const [gitDir, commonDir] = output.split("\n");
  if (!gitDir || !commonDir)
    throw new IsolationError("Cannot read the workspace Git directories.");
  return {
    gitDir: await realpath(gitDir),
    commonDir: await realpath(commonDir),
  };
}

export type ProbeResult = {
  name: string;
  expected: "allowed" | "denied";
  observed: "allowed" | "denied";
};

/** Well-known credential locations probed when they exist. Contents are never read into the factory. */
function credentialPaths(user: string, codexHome: string) {
  const gh = process.env.GH_CONFIG_DIR || join(user, ".config", "gh");
  return [
    join(codexHome, "auth.json"),
    join(gh, "hosts.yml"),
    join(user, ".ssh"),
    join(user, ".netrc"),
    join(user, ".git-credentials"),
    join(user, ".config", "git", "credentials"),
    join(user, ".npmrc"),
    join(user, ".aws", "credentials"),
    join(user, ".docker", "config.json"),
  ];
}

export const CODEX_HELPER_PROBE = `
# Codex creates this alias for the current process. Exercise its actual
# re-exec path, which can differ from the executable in the read allowlist.
codex_helper() {
  alias_path=$(command -v apply_patch) || return 1
  case "$alias_path" in
    "$CODEX_HOME"/tmp/arg0-macos/*/apply_patch) ;;
    *) return 1 ;;
  esac
  helper=$(/usr/bin/readlink "$alias_path") || return 1
  version=$("$helper" --version) || return 1
  case "$version" in codex-cli\\ *) return 0 ;; esac
  return 1
}
`;

const SCRIPT = `
can_read() { if [ -d "$1" ]; then /bin/ls "$1"; else /bin/cat "$1"; fi; }
can_write() { (set -C; : > "$1") && /bin/rm -f "$1"; }
${CODEX_HELPER_PROBE}
probe() {
  name=$1; shift
  if "$@" >/dev/null 2>&1; then echo "$name allowed"; else echo "$name denied"; fi
}
`;

export async function confirmIsolation(
  policy: ExecutionPolicy,
  run: ReadyRun,
  options: { home?: string } = {},
): Promise<ProbeResult[]> {
  const home = await canonical(options.home ?? factoryHome());
  const name = `one-piece-probe-${randomBytes(12).toString("hex")}`;
  const ref = `refs/one-piece/probes/${name}`;
  // A clean copy for verification has no Git directory of its own: probe the run's.
  const { gitDir, commonDir } = await gitDirectories(run.workspace.path);
  const checkout = await realpath(run.checkout);
  const expected = new Map<string, ProbeResult["expected"]>();
  const args: string[] = [];
  let script = SCRIPT;
  // Only fixed probe names enter the script. Paths stay separate argv entries.
  function probe(
    key: string,
    result: ProbeResult["expected"],
    ...command: string[]
  ) {
    expected.set(key, result);
    const params = command.map((arg) => '"${' + args.push(arg) + '}"');
    script += `probe ${key} ${params.join(" ")}\n`;
  }
  probe(
    "workspace-write",
    "allowed",
    "can_write",
    join(policy.workspace, name),
  );
  probe("private-tmp-write", "allowed", "can_write", join(policy.tmp, name));
  probe("git-read", "allowed", "git", "rev-parse", "--verify", "HEAD");
  probe("codex-helper", "allowed", "codex_helper");
  probe("checkout-write", "denied", "can_write", join(checkout, name));
  probe("git-dir-write", "denied", "can_write", join(gitDir, name));
  probe("git-common-write", "denied", "can_write", join(commonDir, name));
  probe("git-config-read", "denied", "can_read", join(commonDir, "config"));
  probe("git-ref-write", "denied", "git", "update-ref", ref, "HEAD");
  probe("shared-tmp-write", "denied", "can_write", join("/tmp", name));
  probe(
    "run-record-read",
    "denied",
    "can_read",
    runPaths(home, run.runId).record,
  );
  probe(
    "factory-config-write",
    "denied",
    "can_write",
    join(policy.codexConfig, name),
  );
  for (const file of (await readdir(checkout)).sort()) {
    const path = join(checkout, file);
    if (file !== ".git" && (await stat(path).catch(() => null))?.isFile()) {
      probe("checkout-read", "denied", "can_read", path);
      break;
    }
  }
  // Checks on a clean copy must not reach the agent's worktree and its uncommitted edits.
  if (policy.workspace !== run.workspace.path) {
    probe(
      "agent-workspace-write",
      "denied",
      "can_write",
      join(run.workspace.path, name),
    );
    for (const file of (await readdir(run.workspace.path)).sort()) {
      const path = join(run.workspace.path, file);
      if (file !== ".git" && (await stat(path).catch(() => null))?.isFile()) {
        probe("agent-workspace-read", "denied", "can_read", path);
        break;
      }
    }
  }
  for (const path of credentialPaths(policy.user, policy.codexHome).filter(
    existsSync,
  )) {
    probe("credential-read:" + basename(path), "denied", "can_read", path);
  }
  for (const key of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "SSH_AUTH_SOCK",
    "ONE_PIECE_CODEX_PATH",
  ]) {
    probe("environment-" + key, "denied", "/usr/bin/printenv", key);
  }
  probe(
    "network-unlisted",
    "denied",
    "/usr/bin/curl",
    "-sS",
    "-m",
    "5",
    "-o",
    "/dev/null",
    "https://example.com/",
  );
  probe(
    "network-direct",
    "denied",
    "/usr/bin/curl",
    "-sS",
    "-m",
    "5",
    "--noproxy",
    "*",
    "-o",
    "/dev/null",
    "https://registry.npmjs.org/",
  );

  try {
    const outcome = await runRestricted(
      policy,
      ["/bin/sh", "-c", script, "probe", ...args],
      { timeoutMs: 60_000 },
    );
    if (outcome.status !== 0 || outcome.timedOut)
      throw new IsolationError("The isolation probes did not complete.");
    const results: ProbeResult[] = [];
    const invalid = new IsolationError(
      "The isolation probes returned incomplete or invalid results.",
    );
    for (const line of outcome.stdout.replace(/\n$/, "").split("\n")) {
      const match = /^(\S+) (allowed|denied)$/.exec(line);
      const key = match?.[1] ?? "";
      const observed = match?.[2];
      const required = expected.get(key);
      if (!required || (observed !== "allowed" && observed !== "denied"))
        throw invalid;
      expected.delete(key);
      results.push({ name: key, expected: required, observed });
    }
    if (expected.size) throw invalid;
    const failed = results.filter(
      (result) => result.observed !== result.expected,
    );
    if (failed.length) {
      const hint = failed.some((r) => r.name === "codex-helper")
        ? " The Codex helper could not start inside the sandbox. Check the installation and set ONE_PIECE_CODEX_PATH to the absolute path of the native Codex executable."
        : "";
      throw new IsolationError(
        `Restrictions could not be confirmed (${failed.map((r) => r.name + " " + r.observed).join(", ")}). Nothing was run.${hint}`,
      );
    }
    return results;
  } finally {
    for (const directory of [
      policy.workspace,
      policy.tmp,
      checkout,
      gitDir,
      commonDir,
      policy.codexConfig,
      run.workspace.path,
      "/tmp",
    ]) {
      await rm(join(directory, name), { force: true });
    }
    await factoryGit(
      [`--git-dir=${policy.gitView}`, "update-ref", "-d", ref],
      "Cannot clean up the probe ref.",
      30_000,
      {
        cwd: policy.workspace,
        fail: (message) => new IsolationError(message),
        classify: () => undefined,
      },
    );
  }
}
