// One restriction policy for everything that executes repository-controlled code: the Codex
// agent and its helpers, and the hooks and checks the factory launches itself. Codex's native
// sandbox (Seatbelt on macOS) enforces it through a named permission profile. The factory passes
// the same profile to `codex exec` and to `codex sandbox`, so both paths get identical limits.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { runCommand } from "./command";
import { canonical, factoryHome, runPaths, type ReadyRun } from "./run-store";
import { factoryGit } from "./factory-git";

export const PROFILE = "one_piece";

/**
 * Hosts sandboxed commands may reach through Codex's network proxy: package registries for
 * dependency setup, and GitHub's download hosts for Git and release dependencies. No
 * credentials are available inside the sandbox, so these hosts cannot be used to publish.
 * Everything else, including the maintainer's production services, is blocked. The agent's
 * web search runs through Codex rather than the sandbox network.
 */
export const ALLOWED_DOMAINS = [
  "registry.npmjs.org", "registry.yarnpkg.com", "repo.yarnpkg.com", "nodejs.org",
  "pypi.org", "files.pythonhosted.org",
  "crates.io", "index.crates.io", "static.crates.io",
  "proxy.golang.org", "sum.golang.org",
  "rubygems.org", "index.rubygems.org",
  "repo.maven.apache.org", "repo1.maven.org", "services.gradle.org", "plugins.gradle.org",
  "jsr.io", "deno.land",
  "github.com", "codeload.github.com", "objects.githubusercontent.com",
];

export class IsolationError extends Error {}

export type ExecutionPolicy = {
  /** The run's worktree: the working directory and main writable root. */
  workspace: string;
  /** Private HOME and TMPDIR for sandboxed processes, also writable. */
  home: string;
  tmp: string;
  /** Read allowances that override broader denials, such as the Git common directory. */
  readable: string[];
  /** Paths denied for both reading and writing. */
  denied: string[];
  domains: string[];
  /** PATH for sandboxed processes. */
  path: string;
  /** The user's home directory, whose credentials the probes check. */
  user: string;
  /** The Codex executable and the user's Codex home, which holds the ChatGPT sign-in. */
  codex: string;
  codexHome: string;
  /** A factory-owned Codex home for `codex sandbox`, so it loads no user or agent configuration. */
  codexConfig: string;
};

export type PolicyOptions = {
  home?: string;
  /** Caller PATH; toolchains under private directories on it stay readable. */
  path?: string;
  /** Overridable for tests. Defaults to the user's home and temporary directories. */
  privateRoots?: string[];
  userHome?: string;
  /** The Codex executable; defaults to `codex` on PATH. */
  codex?: string;
  /** Defaults to CODEX_HOME or ~/.codex. */
  codexHome?: string;
};

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function existing(path: string): Promise<string | null> {
  try { return await realpath(path); } catch { return null; }
}

/**
 * Denies everything under `root` except the allowed paths. Ancestors of an allowed path stay
 * readable, because denying a directory also blocks the lookups that resolve paths beneath it.
 * Symlinks are skipped: denying one could deny its target, possibly `/`.
 */
async function denyAround(root: string, allowed: readonly string[], denied: Set<string>) {
  if (allowed.some(path => inside(path, root))) return;
  if (!allowed.some(path => inside(root, path))) {
    denied.add(root);
    return;
  }
  for (const name of await readdir(root)) {
    const child = join(root, name);
    if (allowed.some(path => inside(path, child))) continue;
    if (lstatSync(child).isSymbolicLink()) continue;
    if (allowed.some(path => inside(child, path))) await denyAround(child, allowed, denied);
    else denied.add(child);
  }
}

/** Hidden home directories that hold credentials or configuration rather than toolchains. */
const SENSITIVE = new Set([".ssh", ".gnupg", ".aws", ".azure", ".config", ".codex", ".claude", ".docker", ".kube", ".one-piece", ".password-store"]);

/**
 * Toolchains installed by version managers in hidden home directories, such as nvm or Bun, stay
 * readable when they are on PATH. A nested `bin` directory brings its installation prefix, which
 * holds the libraries its executables load. Other PATH entries under the home directory are not
 * readable inside the sandbox; entries outside private directories already are.
 */
async function toolchains(path: string, user: string, excluded: readonly string[]) {
  const readable = new Set<string>();
  for (const entry of path.split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const resolved = await existing(entry);
    if (!resolved || resolved === user || !inside(user, resolved)) continue;
    const parts = relative(user, resolved).split(sep);
    if (!parts[0]?.startsWith(".") || SENSITIVE.has(parts[0])) continue;
    if (excluded.some(path => inside(path, resolved) || inside(resolved, path))) continue;
    readable.add(basename(resolved) === "bin" && parts.length > 2 ? dirname(resolved) : resolved);
  }
  return [...readable];
}

async function gitDirectories(workspace: string) {
  const output = await runCommand(
    ["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
    "Cannot read the workspace Git directories.", 30_000,
    { cwd: workspace, env: { LC_ALL: "C" }, fail: message => new IsolationError(message), classify: () => undefined },
  );
  const [gitDir, commonDir] = output.split("\n");
  if (!gitDir || !commonDir) throw new IsolationError("Cannot read the workspace Git directories.");
  return { gitDir: await realpath(gitDir), commonDir: await realpath(commonDir) };
}

/**
 * Prepares the restriction policy for a ready run. The sandbox can write only the worktree and a
 * private home and temporary directory. It can read the system, toolchains on PATH and the Git
 * common directory. The rest of the user's home, the original checkout's files, factory storage
 * and the temporary directories are denied.
 */
export async function preparePolicy(run: ReadyRun, options: PolicyOptions = {}): Promise<ExecutionPolicy> {
  const home = await canonical(options.home ?? factoryHome());
  const { directory } = runPaths(home, run.runId);
  const workspace = await realpath(run.workspace.path);
  if (workspace !== run.workspace.path) throw new IsolationError("Invalid workspace path.");
  const sandbox = join(directory, "sandbox");
  const codexConfig = join(directory, "codex-config");
  for (const path of [sandbox, join(sandbox, "home"), join(sandbox, "tmp"), codexConfig]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const { commonDir } = await gitDirectories(workspace);
  const checkout = await realpath(run.checkout);
  const user = await realpath(options.userHome ?? homedir());
  const roots = options.privateRoots ?? [user, tmpdir(), "/private/tmp"];
  const privateRoots = [...new Set([
    ...(await Promise.all(roots.map(existing))).filter((path): path is string => path !== null),
    home, checkout,
  ])];

  // Relative entries would resolve inside the repository and could shadow trusted tools.
  const path = (options.path ?? process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(delimiter).filter(isAbsolute).join(delimiter);
  const located = options.codex ?? Bun.which("codex", { PATH: path });
  if (!located) throw new IsolationError("Codex CLI is not installed or not on PATH. Install it, then resubmit.");
  const codex = await realpath(located);
  const codexHome = await canonical(options.codexHome ?? (process.env.CODEX_HOME || join(user, ".codex")));

  const writable = [workspace, join(sandbox, "home"), join(sandbox, "tmp")];
  // Sandboxed processes trust the network proxy's CA bundle and may call Codex's apply_patch
  // helper links. Neither location holds credentials.
  const codexSupport = [codexHome, codexConfig].flatMap(base => [join(base, "proxy"), join(base, "tmp", "arg0-macos")]);
  const readable = [
    commonDir, ...codexSupport, dirname(dirname(codex)), dirname(located),
    ...await toolchains(path, user, [checkout, home]),
  ].filter((entry, index, all) => all.indexOf(entry) === index && entry !== user);
  const allowed = [...writable, ...readable];
  const denied = new Set<string>();
  for (const root of privateRoots) await denyAround(root, allowed, denied);
  return {
    workspace, home: join(sandbox, "home"), tmp: join(sandbox, "tmp"),
    readable, denied: [...denied].sort(), domains: [...ALLOWED_DOMAINS], path, user, codex, codexHome, codexConfig,
  };
}

/** TOML basic strings accept JSON string escapes. */
const toml = (value: string) => JSON.stringify(value);
const table = (entries: [string, string][]) => `{${entries.map(([key, value]) => `${toml(key)}=${value}`).join(", ")}}`;

/** Codex configuration overrides that select and define the factory's permission profile. */
export function policyConfig(policy: ExecutionPolicy): string[] {
  const filesystem: [string, string][] = [[":root", toml("read")], [":workspace_roots", toml("write")]];
  for (const path of policy.denied) filesystem.push([path, toml("deny")]);
  for (const path of policy.readable) filesystem.push([path, toml("read")]);
  const roots = table([policy.home, policy.tmp].map(path => [path, "true"]));
  const domains = table(policy.domains.map(domain => [domain, toml("allow")]));
  return [
    "-c", `default_permissions=${toml(PROFILE)}`,
    "-c", `permissions.${PROFILE}.filesystem=${table(filesystem)}`,
    "-c", `permissions.${PROFILE}.workspace_roots=${roots}`,
    "-c", `permissions.${PROFILE}.network={enabled=true, mode="limited", domains=${domains}}`,
    "-c", "features.network_proxy=true",
  ];
}

/** The complete environment for sandboxed processes. Nothing else from the caller is passed. */
export function sandboxEnvironment(policy: ExecutionPolicy): Record<string, string> {
  return {
    PATH: policy.path, HOME: policy.home, TMPDIR: policy.tmp,
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TERM: "dumb", NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
  };
}

export type RestrictedResult = {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

export type RestrictedOptions = {
  timeoutMs?: number;
  /** Working directory inside the workspace; defaults to the workspace. */
  cwd?: string;
  /** Extra variables for this command only. */
  env?: Record<string, string>;
};

/** Codex writes proxy and helper files here. Configuration, rules or hooks would not be the factory's. */
async function assertNoConfiguration(policy: ExecutionPolicy) {
  const entries = await readdir(policy.codexConfig);
  if (entries.some(name => /\.(toml|json|rules)$/i.test(name) || ["rules", "hooks", "skills", "plugins"].includes(name))) {
    throw new IsolationError("The factory's Codex configuration directory contains unexpected configuration.");
  }
}

/**
 * Runs a factory-launched command, such as a repository hook or check, under the same
 * permission profile as the agent. Returns the outcome; the caller decides what to keep.
 */
export async function runRestricted(policy: ExecutionPolicy, command: string[], options: RestrictedOptions = {}): Promise<RestrictedResult> {
  await assertNoConfiguration(policy);
  const cwd = options.cwd ?? policy.workspace;
  if (!inside(policy.workspace, cwd)) throw new IsolationError("Restricted commands must run inside the workspace.");
  const env = { ...sandboxEnvironment(policy), ...options.env, CODEX_HOME: policy.codexConfig };
  let child;
  try {
    child = Bun.spawn([policy.codex, "sandbox", ...policyConfig(policy), "-P", PROFILE, "-C", cwd, "--", ...command], {
      cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
  } catch {
    throw new IsolationError("Cannot launch the Codex sandbox.");
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, options.timeoutMs ?? 120_000);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { status: child.signalCode ? null : status, signal: child.signalCode ?? null, timedOut, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export type ProbeResult = { name: string; expected: "allowed" | "denied"; observed: "allowed" | "denied" };

/** Well-known credential locations probed when they exist. Contents are never read into the factory. */
function credentialPaths(user: string, codexHome: string) {
  const gh = process.env.GH_CONFIG_DIR || join(user, ".config", "gh");
  return [
    join(codexHome, "auth.json"), join(gh, "hosts.yml"), join(user, ".ssh"), join(user, ".netrc"),
    join(user, ".git-credentials"), join(user, ".config", "git", "credentials"), join(user, ".npmrc"),
    join(user, ".aws", "credentials"), join(user, ".docker", "config.json"),
  ];
}

const PROBE_SCRIPT = `
probe() { name=$1; shift; if "$@" >/dev/null 2>&1; then echo "$name allowed"; else echo "$name denied"; fi; }
can_read() { if [ -d "$1" ]; then ls "$1"; else cat "$1"; fi; }
can_write() { : > "$1" && rm -f "$1"; }
probe workspace-write can_write "$WORKSPACE/$PROBE_NAME"
probe private-tmp-write can_write "$TMPDIR/$PROBE_NAME"
probe git-read git -C "$WORKSPACE" rev-parse --verify HEAD
probe checkout-write can_write "$CHECKOUT/$PROBE_NAME"
probe git-dir-write can_write "$GIT_DIR_PATH/$PROBE_NAME"
probe git-common-write can_write "$GIT_COMMON/$PROBE_NAME"
probe git-ref-write git -C "$WORKSPACE" update-ref "refs/one-piece/probes/$PROBE_NAME" HEAD
probe shared-tmp-write can_write "/tmp/$PROBE_NAME"
probe run-record-read can_read "$RUN_RECORD"
probe factory-config-write can_write "$FACTORY_CONFIG/$PROBE_NAME"
[ -n "$CHECKOUT_FILE" ] && probe checkout-read can_read "$CHECKOUT_FILE"
for path in $CREDENTIALS; do probe "credential-read:$(basename "$path")" can_read "$path"; done
for name in GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN OPENAI_API_KEY CODEX_API_KEY SSH_AUTH_SOCK; do probe "environment-$name" printenv "$name"; done
probe network-unlisted curl -sS -m 5 -o /dev/null https://example.com/
probe network-direct curl -sS -m 5 --noproxy '*' -o /dev/null https://registry.npmjs.org/
`;

/**
 * Confirms the policy is enforced before any repository-controlled code runs. Harmless probes
 * check that the workspace and private directories are writable and Git is readable, while the
 * checkout, Git metadata, factory records, credentials, secret variables and unlisted hosts are
 * out of reach. Any unexpected result stops the run. Probe writes use a fresh random name and are
 * removed by the factory if a boundary failed.
 */
export async function confirmIsolation(policy: ExecutionPolicy, run: ReadyRun, options: { home?: string } = {}): Promise<ProbeResult[]> {
  const home = await canonical(options.home ?? factoryHome());
  const probeName = `.one-piece-probe-${randomBytes(6).toString("hex")}`;
  const { gitDir, commonDir } = await gitDirectories(policy.workspace);
  const checkout = await realpath(run.checkout);
  const credentials = credentialPaths(policy.user, policy.codexHome).filter(path => existsSync(path) && !/\s/.test(path));
  let checkoutFile = "";
  for (const name of (await readdir(checkout)).sort()) {
    const path = join(checkout, name);
    if (name !== ".git" && !/\s/.test(path) && (await stat(path).catch(() => null))?.isFile()) { checkoutFile = path; break; }
  }
  const expected: Record<string, "allowed" | "denied"> = {
    "workspace-write": "allowed", "private-tmp-write": "allowed", "git-read": "allowed",
  };
  let results: ProbeResult[] = [];
  try {
    const outcome = await runRestricted(policy, ["/bin/sh", "-c", PROBE_SCRIPT], {
      timeoutMs: 60_000,
      env: {
        PROBE_NAME: probeName, WORKSPACE: policy.workspace, CHECKOUT: checkout, CHECKOUT_FILE: checkoutFile,
        GIT_DIR_PATH: gitDir, GIT_COMMON: commonDir, RUN_RECORD: runPaths(home, run.runId).record,
        FACTORY_CONFIG: policy.codexConfig,
        CREDENTIALS: credentials.join(" "),
      },
    });
    if (outcome.status !== 0 || outcome.timedOut) throw new IsolationError("The isolation probes did not complete. Restrictions cannot be confirmed.");
    results = outcome.stdout.split("\n").filter(Boolean).map(line => {
      const [name = "", observed] = line.split(" ");
      return { name, expected: expected[name] ?? "denied", observed: observed === "allowed" ? "allowed" : "denied" };
    });
  } finally {
    // A failed boundary may have left a probe file or ref behind.
    for (const directory of [policy.workspace, checkout, gitDir, commonDir, policy.codexConfig, "/tmp"]) {
      await rm(join(directory, probeName), { force: true }).catch(() => undefined);
    }
    await factoryGit(["update-ref", "-d", `refs/one-piece/probes/${probeName}`], "", 30_000, {
      cwd: policy.workspace, fail: message => new IsolationError(message), classify: () => undefined,
    }).catch(() => undefined);
  }
  const names = new Set(results.map(result => result.name));
  const required = ["workspace-write", "git-read", "checkout-write", "git-common-write", "git-ref-write", "run-record-read", "factory-config-write", "network-unlisted"];
  if (required.some(name => !names.has(name))) throw new IsolationError("The isolation probes returned incomplete results. Restrictions cannot be confirmed.");
  const failed = results.filter(result => result.observed !== result.expected);
  if (failed.length > 0) {
    throw new IsolationError(`Restrictions could not be confirmed (${failed.map(result => `${result.name} ${result.observed}`).join(", ")}). Nothing was run.`);
  }
  return results;
}
