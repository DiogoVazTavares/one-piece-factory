import { afterAll, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { confirmBun, environmentProbe, usesBun } from "../src/bun-probe";
import {
  IsolationError,
  preparePolicy,
  type ExecutionPolicy,
} from "../src/execution-policy";
import { git, installedCodex, preparedRun, sandboxAvailable } from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-bun-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

async function repository(files: Record<string, string>) {
  const directory = await mkdtemp(join(temporary, "repository-"));
  for (const [name, content] of Object.entries(files))
    await writeFile(join(directory, name), content);
  return directory;
}

const manifest = (data: unknown) => ({ "package.json": JSON.stringify(data) });

test("recognises repositories that use Bun", async () => {
  for (const files of [
    { "bun.lock": "{}" },
    { "bun.lockb": "" },
    { "bunfig.toml": "" },
    manifest({ packageManager: "bun@1.3.10" }),
    manifest({ engines: { bun: ">=1.3" } }),
    manifest({ scripts: { test: "bun test" } }),
    manifest({ scripts: { test: "bun&&echo ok" } }),
    manifest({ scripts: { test: "env CI=1 /opt/homebrew/bin/bun test" } }),
    manifest({ scripts: { test: "sh -c 'bun test'" } }),
    manifest({ scripts: { lint: "tsc && bunx eslint ." } }),
  ])
    expect(await usesBun(await repository(files))).toBe(true);
});

test("leaves other repositories alone", async () => {
  for (const files of [
    {},
    { "package-lock.json": "{}" },
    manifest({
      packageManager: "pnpm@9.0.0",
      engines: { node: ">=22" },
      scripts: { build: "rollup --bundle", test: "node --test" },
    }),
    manifest({ scripts: { test: "echo bun is optional" } }),
    manifest({ scripts: { test: "node tools/check.js bun" } }),
    manifest({ scripts: { test: "echo 'node && bun test'" } }),
    { "package.json": "not json" },
    { "package.json": "null" },
  ])
    expect(await usesBun(await repository(files))).toBe(false);
});

test("requires the private HOME, TMPDIR and resolved temporary directory independently", () => {
  const home = temporary;
  const tmp = join(temporary, "tmp");
  function check(expectedTmp: string, HOME: string, TMPDIR: string) {
    return Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        environmentProbe({ home, tmp: expectedTmp }),
      ],
      {
        cwd: temporary,
        env: { HOME, TMPDIR },
      },
    ).exitCode;
  }
  expect(check(tmp, home, tmp)).toBe(0);
  expect(check(tmp, "/other", tmp)).toBe(1);
  // A child passes the tmpdir() containment check but isn't the assigned TMPDIR.
  expect(check(tmp, home, join(tmp, "child"))).toBe(1);
  // Bun preserves the slash in TMPDIR but strips it from os.tmpdir().
  expect(check(tmp + "/", home, tmp + "/")).toBe(1);
});

test("does not follow a symlinked marker or manifest out of the repository", async () => {
  const outside = await repository(manifest({ packageManager: "bun@1.3.10" }));
  const directory = await repository({});
  await symlink(join(outside, "package.json"), join(directory, "package.json"));
  await symlink(join(outside, "package.json"), join(directory, "bun.lock"));
  expect(await usesBun(directory)).toBe(false);
});

test("runs nothing for a repository that does not use Bun", async () => {
  const workspace = await repository(
    manifest({ scripts: { test: "node --test" } }),
  );
  // Every path but the workspace is missing, so any attempt to launch the sandbox would throw.
  const missing = join(temporary, "missing");
  const policy: ExecutionPolicy = {
    workspace,
    home: missing,
    tmp: missing,
    gitView: missing,
    readable: [],
    domains: [],
    path: "",
    user: missing,
    codex: missing,
    codexHome: missing,
    codexConfig: missing,
  };
  expect(await confirmBun(policy)).toEqual([]);
  expect(await readdir(workspace)).toEqual(["package.json"]);
});

/**
 * The trigger for #47 without Codex: Bun starts below one unreadable directory but not below
 * two. If this test fails because Bun now starts below two, Bun has fixed the upstream bug and
 * the Bun probe should start passing inside the sandbox.
 */
test.skipIf(process.platform !== "darwin")(
  "Bun cannot start below two directories it may not list",
  async () => {
    const root = await mkdtemp(join(temporary, "layout-"));
    const project = join(root, "a", "b", "project");
    const tmp = join(root, "tmp");
    await mkdir(project, { recursive: true });
    await mkdir(tmp);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ scripts: { probe: "echo started" } }),
    );
    const bun = await realpath(process.execPath);
    const start = async (denied: string[]) => {
      const rules = denied
        .map((path) => `(literal ${JSON.stringify(join(root, path))})`)
        .join(" ");
      const profile = `(version 1)\n(allow default)\n(deny file-read-data ${rules})\n`;
      const sandboxed = (...args: string[]) =>
        Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, bun, ...args], {
          cwd: project,
          env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: tmp },
        });
      const environment = sandboxed(
        "-e",
        "console.log(process.env.TMPDIR === " + JSON.stringify(tmp) + ")",
      );
      const script = sandboxed("run", "--silent", "probe");
      return {
        environment: environment.stdout.toString().trim(),
        script:
          script.exitCode === 0
            ? script.stdout.toString().trim()
            : script.stderr.toString(),
      };
    };
    expect(await start(["a/b"])).toEqual({
      environment: "true",
      script: "started",
    });
    const blocked = await start(["a", "a/b"]);
    expect(blocked.environment).toBe("false");
    expect(blocked.script).toContain("CouldntReadCurrentDirectory");
  },
  SLOW,
);

/** A prepared run whose workspace uses Bun, with this test's own Bun readable in the sandbox. */
async function bunFixture() {
  const f = await preparedRun(temporary, {
    files: {
      "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
      "bun.lock": "{}\n",
    },
  });
  const user = await mkdtemp(join(temporary, "user-"));
  const policy = await preparePolicy(f.run, {
    home: f.home,
    path: "/usr/bin:/bin",
    userHome: user,
    codex: installedCodex!,
    codexHome: join(user, ".codex"),
  });
  const bun = await realpath(process.execPath);
  return {
    ...f,
    policy: {
      ...policy,
      path: `${dirname(bun)}:${policy.path}`,
      readable: [...policy.readable, dirname(bun)],
    },
  };
}

test.skipIf(!sandboxAvailable)(
  "stops a Bun repository before any work, with a diagnostic, and removes the probe",
  async () => {
    const f = await bunFixture();
    const failure = await confirmBun(f.policy).catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("bun-environment failed");
    expect(failure.message).toContain("bun-temporary-directory failed");
    expect(failure.message).toContain("bun-package-script failed");
    expect(failure.message).toContain("Nothing was run.");
    expect(failure.message).toContain("One possible cause");
    expect(failure.message).toContain("Node.js");
    expect(await git(f.run.workspace.path, "status", "--porcelain")).toBe("");
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "reports a missing Bun separately",
  async () => {
    const f = await bunFixture();
    const failure = await confirmBun({
      ...f.policy,
      path: "/usr/bin:/bin",
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("Bun is not on the sandbox's PATH");
    expect(await git(f.run.workspace.path, "status", "--porcelain")).toBe("");
  },
  SLOW,
);

test.skipIf(!sandboxAvailable)(
  "passes once Bun can list the workspace's ancestors",
  async () => {
    const f = await bunFixture();
    // Deliberately broad, to show the probe passes when the directory walk succeeds.
    const results = await confirmBun({
      ...f.policy,
      readable: [...f.policy.readable, "/"],
    });
    expect(results).toEqual([
      { name: "bun-available", passed: true },
      { name: "bun-environment", passed: true },
      { name: "bun-temporary-directory", passed: true },
      { name: "bun-package-script", passed: true },
    ]);
    expect(await git(f.run.workspace.path, "status", "--porcelain")).toBe("");
  },
  SLOW,
);
