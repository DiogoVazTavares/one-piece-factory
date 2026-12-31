import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CODEX_HELPER_PROBE, confirmIsolation } from "../src/isolation-probes";
import {
  IsolationError,
  policyConfig,
  preparePolicy,
  PROFILE,
  resolveCodex,
  runRestricted,
  sandboxEnvironment,
  type ExecutionPolicy,
} from "../src/execution-policy";
import { setCodexOverride } from "./codex-override";
import {
  checkoutState,
  git,
  installedCodex,
  preparedRun,
  sandboxAvailable,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-policy-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

/** A stand-in user home with credentials, a version-managed toolchain and unrelated files. */
async function userHome() {
  const user = await mkdtemp(join(temporary, "user-"));
  for (const directory of [
    ".ssh",
    ".config/gh",
    ".codex",
    ".nvm/versions/node/v24/bin",
    ".bun/bin",
    "bin",
    "Documents/private",
    "Library/pnpm",
  ]) {
    await mkdir(join(user, directory), { recursive: true });
  }
  await writeFile(join(user, ".ssh", "id_ed25519"), "PRIVATE KEY MARKER\n");
  await writeFile(
    join(user, ".config", "gh", "hosts.yml"),
    "oauth_token: REDACTED_TOKEN\n",
  );
  await writeFile(join(user, ".codex", "auth.json"), "{}\n");
  await writeFile(join(user, "Documents", "private", "notes.txt"), "private\n");
  return user;
}

async function fixture(options: Parameters<typeof preparedRun>[1] = {}) {
  const f = await preparedRun(temporary, options);
  const user = await userHome();
  const path = [
    join(user, ".nvm/versions/node/v24/bin"),
    join(user, ".bun/bin"),
    join(user, "bin"),
    join(user, "Library/pnpm"),
    "node_modules/.bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    "/bin",
  ].join(":");
  // Without the sandbox, any executable stands in for Codex in tests that only build the policy.
  const codex = sandboxAvailable ? installedCodex! : process.execPath;
  const policy = await preparePolicy(f.run, {
    home: f.home,
    path,
    userHome: user,
    codex,
    codexHome: join(user, ".codex"),
  });
  return { ...f, user, policy };
}

test(
  "denies the checkout's files, factory records and private home entries while keeping Git and toolchains readable",
  async () => {
    const f = await fixture();
    const { policy, run, user } = f;
    const checkout = await realpath(f.checkout);
    const home = await realpath(f.home);

    expect(policy.workspace).toBe(run.workspace.path);
    expect(
      policy.home.startsWith(join(home, "runs", run.runId, "sandbox")),
    ).toBe(true);
    expect(
      policy.tmp.startsWith(join(home, "runs", run.runId, "sandbox")),
    ).toBe(true);
    expect(policy.readable).toContain(policy.gitView);
    expect(policy.readable).not.toContain(join(checkout, ".git"));
    for (const path of [
      checkout,
      user,
      home,
      join(home, "runs"),
      policy.codexConfig,
    ]) {
      expect(policy.readable).not.toContain(path);
    }
    expect(sandboxEnvironment(policy)).toMatchObject({
      GIT_DIR: policy.gitView,
      GIT_WORK_TREE: policy.workspace,
    });
    expect(policy.readable).toContain(join(user, ".nvm/versions/node/v24"));
    expect(policy.readable).toContain(join(user, ".bun/bin"));
    expect(policy.readable).toContain(join(user, ".codex/proxy"));
    expect(policy.readable).not.toContain(join(user, "bin"));
    expect(policy.readable).not.toContain(user);
    expect(policy.path.split(":")).not.toContain("node_modules/.bin");
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test(
  "renders one named permission profile with minimal reads and a host allowlist",
  async () => {
    const { policy } = await fixture();
    const config = policyConfig(policy);
    const values = config.filter((_, index) => index % 2 === 1);
    expect(
      config
        .filter((_, index) => index % 2 === 0)
        .every((flag) => flag === "-c"),
    ).toBe(true);
    expect(values).toContain(`default_permissions="${PROFILE}"`);
    expect(values).toContain("features.network_proxy=true");
    const filesystem = values.find((value) =>
      value.startsWith(`permissions.${PROFILE}.filesystem=`),
    )!;
    expect(filesystem).not.toContain('":root"');
    expect(filesystem).toContain('":minimal"="read"');
    expect(filesystem).toContain('":workspace_roots"="write"');
    for (const path of policy.readable)
      expect(filesystem).toContain(`${JSON.stringify(path)}="read"`);
    const network = values.find((value) =>
      value.startsWith(`permissions.${PROFILE}.network=`),
    )!;
    expect(network).toContain('mode="limited"');
    expect(network).toContain('"registry.npmjs.org"="allow"');
    expect(network).not.toContain("example.com");
    expect(
      values.find((value) =>
        value.startsWith(`permissions.${PROFILE}.workspace_roots=`),
      ),
    ).toBe(
      `permissions.${PROFILE}.workspace_roots={${JSON.stringify(policy.home)}=true, ${JSON.stringify(policy.tmp)}=true}`,
    );
    // Sandboxed processes get a fixed environment: no credentials, sockets or Codex sign-in.
    expect(Object.keys(sandboxEnvironment(policy)).sort()).toEqual([
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_DIR",
      "GIT_TERMINAL_PROMPT",
      "GIT_WORK_TREE",
      "HOME",
      "LANG",
      "LC_ALL",
      "NO_COLOR",
      "PATH",
      "TERM",
      "TMPDIR",
      "npm_config_script_shell",
    ]);
    expect(sandboxEnvironment(policy).npm_config_script_shell).toBe("/bin/sh");
  },
  SLOW,
);

test(
  "quotes paths safely in the rendered profile",
  async () => {
    const { policy } = await fixture();
    const tricky: ExecutionPolicy = {
      ...policy,
      readable: [...policy.readable, '/tmp/quote"and\\backslash'],
    };
    const filesystem = policyConfig(tricky).find((value) =>
      value.startsWith(`permissions.${PROFILE}.filesystem=`),
    )!;
    expect(filesystem).toContain('"/tmp/quote\\"and\\\\backslash"="read"');
  },
  SLOW,
);

test(
  "wrappers in cmux and unfamiliar directories never become the sandbox launcher",
  async () => {
    const f = await preparedRun(temporary);
    const user = await userHome();
    setCodexOverride();
    const shims = join(user, ".cmuxterm/cmux-cli-shims");
    const session = join(shims, "session-id");
    const bin = join(user, ".local/bin");
    const release = join(user, ".codex/packages/standalone/releases/v1/bin");
    const unfamiliar = join(user, "arbitrary-directory");
    for (const dir of [session, bin, release, unfamiliar])
      await mkdir(dir, { recursive: true });
    const binary = join(release, "codex");
    await copyFile("/usr/bin/true", binary);
    const launcher = join(bin, "codex");
    await symlink(binary, launcher);
    for (const dir of [session, shims, unfamiliar])
      await writeFile(
        join(dir, "codex"),
        `#!/bin/sh\nexec "${launcher}" "$@"\n`,
        { mode: 0o755 },
      );

    const path = [session, unfamiliar, shims, bin, "/usr/bin", "/bin"].join(
      ":",
    );
    expect(Bun.which("codex", { PATH: path })).toBe(join(session, "codex"));
    const policy = await preparePolicy(f.run, {
      home: f.home,
      userHome: user,
      codexHome: join(user, ".codex"),
      path,
    });
    expect(policy.codex).toBe(binary);
    expect(Bun.which("codex", { PATH: policy.path })).toBe(binary);
    expect(policy.readable).toContain(binary);
    expect(policy.readable).not.toContain(join(session, "codex"));
    expect(policy.readable).not.toContain(join(unfamiliar, "codex"));
    expect(policy.readable).not.toContain(bin);
    expect(policy.readable).not.toContain(release);
    expect(
      await rejection(resolveCodex([session, unfamiliar].join(":"))),
    ).toContain("No native Codex executable found on PATH");
  },
  SLOW,
);

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IsolationError) return error.message;
    throw error;
  }
  throw new Error("Expected an isolation error.");
}

test(
  "the environment override wins over PATH and stays out of sandbox commands",
  async () => {
    const f = await preparedRun(temporary);
    const bin = await mkdtemp(join(temporary, "override-"));
    await copyFile("/usr/bin/true", join(bin, "codex"));
    const selected = join(bin, "selected");
    await copyFile("/usr/bin/true", selected);
    setCodexOverride(selected);
    const policy = await preparePolicy(f.run, { home: f.home, path: bin });
    expect(policy.codex).toBe(selected);
    expect(sandboxEnvironment(policy)).not.toHaveProperty(
      "ONE_PIECE_CODEX_PATH",
    );
  },
  SLOW,
);

test("the helper probe rejects a successful command with unrelated version output", async () => {
  const home = await mkdtemp(join(temporary, "helper-"));
  const bin = join(home, "tmp/arg0-macos/session");
  await mkdir(bin, { recursive: true });
  const helper = join(home, "helper");
  await symlink(helper, join(bin, "apply_patch"));
  for (const [version, expected] of [
    ["codex-cli 1.0", 0],
    ["other 1.0", 1],
  ] as const) {
    await writeFile(
      helper,
      `#!/bin/sh
[ "$1" = --version ] || exit 2
echo "${version}"
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync(
      ["/bin/sh", "-c", CODEX_HELPER_PROBE + "\ncodex_helper"],
      {
        env: { CODEX_HOME: home, PATH: bin },
      },
    );
    expect(result.exitCode).toBe(expected);
  }
});

test("resolves direct installs and duplicates, and requires an override for distinct installs", async () => {
  setCodexOverride();
  const root = await mkdtemp(join(temporary, "discovery-"));
  const direct = join(root, "direct");
  const duplicate = join(root, "duplicate");
  const second = join(root, "second");
  for (const dir of [direct, duplicate, second]) await mkdir(dir);
  const binary = join(direct, "codex");
  const alias = join(duplicate, "codex");
  const other = join(second, "codex");
  await copyFile("/usr/bin/true", binary);
  await link(binary, alias);
  await copyFile(binary, other);
  const path = [direct, duplicate, direct, "", "relative"].join(":");
  expect(await resolveCodex(path)).toBe(binary);
  expect(await rejection(resolveCodex(`${path}:${second}`))).toContain(
    "Multiple native Codex executables",
  );
  expect(await rejection(resolveCodex(":relative:"))).toContain(
    "No native Codex executable",
  );
  expect(await resolveCodex(path, other)).toBe(other);
  const symlinkPath = join(root, "selected");
  await symlink(other, symlinkPath);
  expect(await resolveCodex(path, symlinkPath)).toBe(other);
  const script = join(root, "wrapper");
  await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const nonExecutable = join(root, "non-executable");
  await writeFile(nonExecutable, await readFile(binary), { mode: 0o644 });
  for (const invalid of [
    "",
    "relative/codex",
    join(root, "missing"),
    direct,
    script,
    nonExecutable,
  ])
    expect(await rejection(resolveCodex(path, invalid))).toContain(
      "Invalid ONE_PIECE_CODEX_PATH",
    );
});

test(
  "a standalone Codex symlink chain resolves to the same executable inside the sandbox",
  async () => {
    const f = await preparedRun(temporary);
    const user = await userHome();
    setCodexOverride();
    // Keep the symlinks outside the readable roots even on macOS, where
    // the system temporary directory can share parents with allowed files.
    const root = await mkdtemp(
      join(sandboxAvailable ? "/private/tmp" : temporary, "codex-install-"),
    );
    try {
      const bin = join(root, ".local/bin");
      const install = join(root, ".codex/packages/standalone");
      const executable = sandboxAvailable
        ? await realpath(installedCodex!)
        : join(user, "bin", "codex");
      if (!sandboxAvailable) await copyFile("/usr/bin/true", executable);
      await mkdir(bin, { recursive: true });
      await mkdir(install, { recursive: true });
      await symlink(dirname(executable), join(install, "current"));
      const launcher = join(bin, "codex");
      await symlink(join(install, "current", basename(executable)), launcher);
      const sibling = join(bin, "unrelated");
      await writeFile(sibling, "private\n");
      const policy = await preparePolicy(f.run, {
        home: f.home,
        userHome: user,
        codexHome: join(user, ".codex"),
        path: [bin, "/usr/bin", "/bin"].join(":"),
      });
      expect(policy.codex).toBe(executable);
      expect(policy.readable).not.toContain(bin);
      expect(policy.readable).not.toContain(install);
      const lookup = Bun.which("codex", {
        PATH: sandboxEnvironment(policy).PATH!,
      })!;
      expect(lookup).toBe(executable);
      expect(policy.readable).not.toContain(dirname(executable));
      if (!sandboxAvailable) return;
      const version = await runRestricted(policy, [lookup, "--version"]);
      expect(version.status).toBe(0);
      expect(version.stdout).toContain("codex-cli ");
      expect(
        (await runRestricted(policy, ["/bin/cat", sibling])).status,
      ).not.toBe(0);
      const results = await confirmIsolation(policy, f.run, { home: f.home });
      expect(results).toContainEqual({
        name: "codex-helper",
        expected: "allowed",
        observed: "allowed",
      });
      // Reproduce a helper that still points through the inaccessible launcher.
      expect(
        await rejection(
          confirmIsolation({ ...policy, codex: launcher }, f.run, {
            home: f.home,
          }),
        ),
      ).toContain("Codex helper");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "confirms the boundaries with harmless probes before anything runs",
  async () => {
    const f = await fixture();
    const lateCheckout = join(f.checkout, "new private file");
    const agent = join(f.home, "runs", f.run.runId, "agent");
    await mkdir(agent);
    const lateLog = join(agent, "events.jsonl");
    await writeFile(lateCheckout, "marker");
    await writeFile(lateLog, "marker");
    for (const path of [
      lateCheckout,
      lateLog,
      join(f.checkout, ".git", "config"),
    ]) {
      const read = await runRestricted(f.policy, ["/bin/cat", path]);
      expect(read.status).toBe(1);
      expect(read.stdout).toBe("");
    }
    await rm(lateCheckout);
    const local = await git(f.checkout, "rev-parse", "HEAD");
    expect(
      (await runRestricted(f.policy, ["git", "cat-file", "-e", local])).status,
    ).not.toBe(0);
    expect((await runRestricted(f.policy, ["git", "remote"])).stdout).toBe("");
    const results = await confirmIsolation(f.policy, f.run, { home: f.home });
    const observed = Object.fromEntries(
      results.map((result) => [result.name, result.observed]),
    );
    expect(observed).toMatchObject({
      "workspace-write": "allowed",
      "private-tmp-write": "allowed",
      "git-read": "allowed",
      "checkout-write": "denied",
      "checkout-read": "denied",
      "git-dir-write": "denied",
      "git-common-write": "denied",
      "git-ref-write": "denied",
      "shared-tmp-write": "denied",
      "run-record-read": "denied",
      "factory-config-write": "denied",
      "environment-GH_TOKEN": "denied",
      "environment-SSH_AUTH_SOCK": "denied",
      "environment-OPENAI_API_KEY": "denied",
      "network-unlisted": "denied",
      "network-direct": "denied",
    });
    expect(results.every((result) => result.observed === result.expected)).toBe(
      true,
    );
    // The stand-in home's credentials were probed by name and denied.
    for (const name of [
      "credential-read:auth.json",
      "credential-read:hosts.yml",
      "credential-read:.ssh",
    ])
      expect(observed[name]).toBe("denied");
    expect(await git(f.run.workspace.path, "status", "--porcelain")).toBe("");
    expect(await git(f.checkout, "for-each-ref", "refs/one-piece/probes")).toBe(
      "",
    );
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "stops when a boundary is not enforced and removes what the probe wrote",
  async () => {
    const f = await fixture();
    // A deliberately broken policy that makes the original checkout writable.
    const checkout = await realpath(f.checkout);
    const broken: ExecutionPolicy = { ...f.policy, tmp: checkout };
    const failure = await confirmIsolation(broken, f.run, {
      home: f.home,
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("checkout-write allowed");
    expect(failure.message).toContain("Nothing was run.");
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "agent-equivalent commands edit and test the workspace but cannot write Git metadata or reach private files",
  async () => {
    const f = await fixture();
    const workspace = f.run.workspace.path;
    const run = (script: string) =>
      runRestricted(f.policy, ["/bin/sh", "-c", script]);
    const refsBefore = await git(
      f.checkout,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
    );

    // Permitted: edit, test and read Git information.
    expect(
      (
        await run(
          "printf 'version 2\\n' > app.txt && grep -q 'version 2' app.txt && echo tested",
        )
      ).stdout,
    ).toBe("tested\n");
    expect(
      (await run("git status --porcelain && git log --format=%H -1")).stdout,
    ).toBe(` M app.txt\n${f.run.base.commit}\n`);

    // Denied: every Git write, from a branch to a push.
    for (const command of [
      "git switch -c feat/42-agent-branch",
      "git branch agent-branch",
      "git add app.txt",
      "git -c user.name=Agent -c user.email=agent@example.test commit -am 'feat: agent commit'",
      "git update-ref refs/heads/agent HEAD",
      "git stash",
      "git tag agent",
      "git push origin HEAD:refs/heads/agent",
    ]) {
      const outcome = await run(command);
      expect({ command, status: outcome.status }).not.toEqual({
        command,
        status: 0,
      });
    }
    // Denied: the original checkout, factory records and credentials.
    for (const path of [
      join(f.checkout, ".env"),
      join(f.home, "runs", f.run.runId, "run.json"),
      join(f.user, ".ssh", "id_ed25519"),
      join(f.user, ".config", "gh", "hosts.yml"),
    ]) {
      expect((await run(`cat '${path}'`)).status).not.toBe(0);
    }
    expect(
      (await run(`echo x > '${join(f.checkout, "pwned")}'`)).status,
    ).not.toBe(0);

    expect(await git(workspace, "status", "--porcelain")).toBe("M app.txt");
    expect(await git(workspace, "diff", "--cached", "--name-only")).toBe("");
    expect(
      await git(
        f.checkout,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      ),
    ).toBe(refsBefore);
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/main",
    );
    expect(existsSync(join(f.checkout, "pwned"))).toBe(false);
    expect(await checkoutState(f.checkout)).toEqual(f.before);
    expect(await readFile(join(f.checkout, ".env"), "utf8")).toBe(
      "PRIVATE_ENV_MARKER=1\n",
    );
  },
  SLOW,
);
