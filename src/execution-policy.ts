// One restriction policy for everything that executes repository-controlled code: the Codex
// agent and its helpers, and the hooks and checks the factory launches itself. Codex's native
// sandbox (Seatbelt on macOS) enforces it through a named permission profile. The factory passes
// the same profile to `codex exec` and to `codex sandbox`, so both paths get identical limits.
import { constants } from "node:fs";
import { access, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import { createGitView } from "./git-view";
import { canonical, factoryHome, runPaths, type ReadyRun } from "./run-store";
import { checkpoint, RunStopped, spawn, terminate } from "./supervisor";

export const PROFILE = "one_piece";

/**
 * Hosts sandboxed commands may reach through Codex's network proxy: package registries for
 * dependency setup, and GitHub's download hosts for Git and release dependencies. No
 * credentials are available inside the sandbox, so these hosts cannot be used to publish.
 * Everything else, including the maintainer's production services, is blocked. The agent's
 * web search runs through Codex rather than the sandbox network.
 */
export const ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "nodejs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
  "index.rubygems.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "services.gradle.org",
  "plugins.gradle.org",
  "jsr.io",
  "deno.land",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

export class IsolationError extends Error {}

export type ExecutionPolicy = {
  /** The run's worktree: the working directory and main writable root. */
  workspace: string;
  /** Private HOME and TMPDIR for sandboxed processes, also writable. */
  home: string;
  tmp: string;
  gitView: string;
  readable: string[];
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
  userHome?: string;
  /** Trusted programmatic injection for controlled runs. */
  codex?: string;
  /** Defaults to CODEX_HOME or ~/.codex. */
  codexHome?: string;
};

/**
 * A clean copy of the repository that the factory verifies, in place of the run's worktree.
 * Its private home, temporary directory, Codex configuration and Git view live in `directory`.
 */
export type CopyTarget = { path: string; directory: string; head: string };

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === "" ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  );
}

async function existing(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

const MANAGERS = new Set([
  ".nvm",
  ".bun",
  ".volta",
  ".pyenv",
  ".rbenv",
  ".rustup",
  ".cargo",
  ".asdf",
  ".fnm",
]);

/**
 * Toolchains installed by version managers in hidden home directories, such as nvm or Bun, stay
 * readable when they are on PATH. A nested `bin` directory brings its installation prefix, which
 * holds the libraries its executables load.
 */
async function toolchains(
  path: string,
  user: string,
  excluded: readonly string[],
) {
  const readable = new Set<string>();
  for (const entry of path.split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const resolved = await existing(entry);
    if (!resolved || resolved === user || !inside(user, resolved)) continue;
    const parts = relative(user, resolved).split(sep);
    if (!MANAGERS.has(parts[0]!) || parts.at(-1) !== "bin") continue;
    const prefix = parts.length > 2 ? dirname(resolved) : resolved;
    if (!excluded.some((path) => inside(path, prefix) || inside(prefix, path)))
      readable.add(prefix);
  }
  return [...readable];
}

const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** Relative entries and empty entries can resolve inside the workspace. */
function searchDirectories(path: string) {
  return path.split(delimiter).filter(isAbsolute);
}

const MACH_O = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

async function executable(path: string, native: boolean) {
  try {
    const resolved = await realpath(path);
    const info = await stat(resolved, { bigint: true });
    if (!info.isFile()) return null;
    await access(resolved, constants.X_OK);
    if (native) {
      // Inspect a bounded header without running a potential forwarding script.
      const file = await open(
        resolved,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      try {
        const header = Buffer.alloc(4);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        const magic = header.toString("hex");
        if (
          bytesRead !== header.length ||
          !(process.platform === "darwin"
            ? MACH_O.has(magic)
            : magic === "7f454c46")
        )
          return null;
      } finally {
        await file.close();
      }
    }
    return { path: resolved, identity: `${info.dev}:${info.ino}` };
  } catch {
    return null;
  }
}

/** Choose one native executable without running PATH wrappers. */
export async function resolveCodex(
  path = process.env.PATH ?? "",
  override = process.env.ONE_PIECE_CODEX_PATH,
): Promise<string> {
  const hint =
    "Set ONE_PIECE_CODEX_PATH to the absolute path of the native Codex executable.";
  if (override !== undefined) {
    const selected = isAbsolute(override) && (await executable(override, true));
    if (!selected)
      throw new IsolationError(`Invalid ONE_PIECE_CODEX_PATH. ${hint}`);
    return selected.path;
  }

  const candidates = new Map<string, string>();
  for (const directory of searchDirectories(path)) {
    const candidate = await executable(`${directory}/codex`, true);
    if (candidate && !candidates.has(candidate.identity))
      candidates.set(candidate.identity, candidate.path);
  }
  if (candidates.size === 1) return candidates.values().next().value!;
  if (candidates.size > 1)
    throw new IsolationError(
      `Multiple native Codex executables found on PATH. ${hint}`,
    );
  throw new IsolationError(
    `No native Codex executable found on PATH. Install Codex or locate the binary behind your launcher. ${hint}`,
  );
}

/**
 * The policy for the run's worktree or, with `copy`, for a clean copy the factory verifies. A
 * copy gets its own private home and temporary directory, so nothing the agent left in its
 * sandbox reaches verification.
 */
export async function preparePolicy(
  run: ReadyRun,
  options: PolicyOptions & { copy?: CopyTarget } = {},
): Promise<ExecutionPolicy> {
  const home = await canonical(options.home ?? factoryHome());
  const directory =
    options.copy?.directory ?? runPaths(home, run.runId).directory;
  const target = options.copy?.path ?? run.workspace.path;
  const workspace = await realpath(target);
  if (workspace !== target) throw new IsolationError("Invalid workspace path.");
  const sandbox = join(directory, "sandbox");
  const codexConfig = join(directory, "codex-config");
  for (const path of [
    sandbox,
    join(sandbox, "home"),
    join(sandbox, "tmp"),
    codexConfig,
  ]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const gitView = await createGitView(run, directory, {
    workTree: workspace,
    ...(options.copy ? { head: options.copy.head } : {}),
  });
  const checkout = await realpath(run.checkout);
  const user = await realpath(options.userHome ?? homedir());
  const path = searchDirectories(options.path ?? process.env.PATH ?? "").join(
    delimiter,
  );
  const codex =
    options.codex === undefined
      ? await resolveCodex(path)
      : (await executable(options.codex, false))?.path;
  if (!codex)
    throw new IsolationError("Cannot access the configured Codex executable.");

  // Make child PATH lookups use the selected binary, including when a wrapper
  // or symlink appeared first. Grant read access only to the executable below.
  let sandboxPath = path || SYSTEM_PATH;
  if (basename(codex) === "codex") {
    const bin = dirname(codex);
    if (bin.includes(delimiter))
      throw new IsolationError(
        "The Codex installation path contains a PATH separator.",
      );
    if (sandboxPath.split(delimiter)[0] !== bin)
      sandboxPath = [bin, sandboxPath].join(delimiter);
  }
  const codexHome = await canonical(
    options.codexHome ?? (process.env.CODEX_HOME || join(user, ".codex")),
  );

  // Sandboxed processes trust the network proxy's CA bundle and may call Codex's apply_patch
  // helper links. Neither location holds credentials.
  const codexSupport = [codexHome, codexConfig].flatMap((base) => [
    join(base, "proxy"),
    join(base, "tmp", "arg0-macos"),
  ]);
  const readable = [
    gitView,
    ...codexSupport,
    codex,
    "/System/Library/OpenSSL/openssl.cnf",
    "/private/etc/ssl/cert.pem",
    "/opt/homebrew/bin",
    "/opt/homebrew/Cellar",
    "/opt/homebrew/opt",
    ...(await toolchains(path, user, [checkout, home, codexHome])),
  ];
  if (
    readable.some(
      (root) =>
        inside(root, checkout) ||
        inside(root, home) ||
        inside(root, user) ||
        inside(checkout, root),
    )
  ) {
    throw new IsolationError("A toolchain overlaps protected storage.");
  }
  return {
    workspace,
    home: join(sandbox, "home"),
    tmp: join(sandbox, "tmp"),
    gitView,
    readable,
    domains: [...ALLOWED_DOMAINS],
    path: sandboxPath,
    user,
    codex,
    codexHome,
    codexConfig,
  };
}

/** TOML basic strings accept JSON string escapes. */
const toml = (value: string) => JSON.stringify(value);
const table = (entries: [string, string][]) =>
  `{${entries.map(([key, value]) => `${toml(key)}=${value}`).join(", ")}}`;

/** Codex configuration overrides that select and define the factory's permission profile. */
export function policyConfig(policy: ExecutionPolicy): string[] {
  const filesystem: [string, string][] = [
    [":minimal", toml("read")],
    [":workspace_roots", toml("write")],
    ["/private/tmp", toml("deny")],
  ];
  for (const path of policy.readable) filesystem.push([path, toml("read")]);
  const roots = table([policy.home, policy.tmp].map((path) => [path, "true"]));
  const domains = table(
    policy.domains.map((domain) => [domain, toml("allow")]),
  );
  return [
    "-c",
    `default_permissions=${toml(PROFILE)}`,
    "-c",
    `permissions.${PROFILE}.filesystem=${table(filesystem)}`,
    "-c",
    `permissions.${PROFILE}.workspace_roots=${roots}`,
    "-c",
    `permissions.${PROFILE}.network={enabled=true, mode="limited", domains=${domains}}`,
    "-c",
    "features.network_proxy=true",
  ];
}

/** The complete environment for sandboxed processes. Nothing else from the caller is passed. */
export function sandboxEnvironment(
  policy: ExecutionPolicy,
): Record<string, string> {
  return {
    PATH: policy.path,
    HOME: policy.home,
    TMPDIR: policy.tmp,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    // npm otherwise searches PATH for sh, including inaccessible ancestor directories.
    npm_config_script_shell: "/bin/sh",
    GIT_DIR: policy.gitView,
    GIT_WORK_TREE: policy.workspace,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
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
  /** Called separately for stdout and stderr. Must drain each stream to completion. */
  readOutput?: (stream: ReadableStream<Uint8Array>) => Promise<string>;
  timeoutMs?: number;
  /** Working directory inside the workspace; defaults to the workspace. */
  cwd?: string;
  /** Extra variables for this command only. */
  env?: Record<string, string>;
};

/** Codex writes proxy and helper files here. Configuration, rules or hooks would not be the factory's. */
async function assertNoConfiguration(policy: ExecutionPolicy) {
  const entries = await readdir(policy.codexConfig);
  if (
    entries.some(
      (name) =>
        /\.(toml|json|rules)$/i.test(name) ||
        ["rules", "hooks", "skills", "plugins"].includes(name),
    )
  ) {
    throw new IsolationError(
      "The factory's Codex configuration directory contains unexpected configuration.",
    );
  }
}

/**
 * Runs a factory-launched command, such as a repository hook or check, under the same
 * permission profile as the agent. Returns the outcome; the caller decides what to keep.
 */
export async function runRestricted(
  policy: ExecutionPolicy,
  command: string[],
  options: RestrictedOptions = {},
): Promise<RestrictedResult> {
  await assertNoConfiguration(policy);
  const cwd = await realpath(options.cwd ?? policy.workspace);
  if (!inside(policy.workspace, cwd))
    throw new IsolationError(
      "Restricted commands must run inside the workspace.",
    );
  const env = {
    ...sandboxEnvironment(policy),
    ...options.env,
    CODEX_HOME: policy.codexConfig,
  };
  let child;
  try {
    child = await spawn(
      [
        policy.codex,
        "sandbox",
        ...policyConfig(policy),
        "-P",
        PROFILE,
        "-C",
        cwd,
        "--",
        ...command,
      ],
      {
        cwd,
        env,
        stdin: "ignore",
      },
    );
  } catch (error) {
    if (error instanceof RunStopped) throw error;
    throw new IsolationError("Cannot launch the Codex sandbox.");
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    terminate(child.pid);
  }, options.timeoutMs ?? 120_000);
  try {
    const read =
      options.readOutput ??
      ((stream: ReadableStream<Uint8Array>) => new Response(stream).text());
    const [stdout, stderr, status] = await Promise.all([
      read(child.stdout),
      read(child.stderr),
      child.exited,
    ]);
    checkpoint();
    return {
      status: child.signalCode ? null : status,
      signal: child.signalCode ?? null,
      timedOut,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}
