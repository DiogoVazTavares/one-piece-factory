import { afterAll, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArguments } from "../src/arguments";
import { version } from "../package.json";

const temporary = await mkdtemp(join(tmpdir(), "one-piece-cli-"));
const launcher = resolve(import.meta.dir, "../bin/one-piece");
afterAll(() => rm(temporary, { recursive: true, force: true }));

async function invoke(args: string[], executable = launcher) {
  const child = Bun.spawn([executable, ...args], {
    cwd: temporary,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, status };
}

test("parses defaults and every supported run option", () => {
  expect(parseArguments(["run", "42"])).toEqual({
    kind: "run",
    issue: 42,
    verbose: false,
    restart: false,
    attribution: true,
  });
  expect(
    parseArguments(["run", "--verbose", "42", "--restart", "--no-attribution"]),
  ).toEqual({
    kind: "run",
    issue: 42,
    verbose: true,
    restart: true,
    attribution: false,
  });
});

for (const args of [
  ["run"],
  ["run", "0"],
  ["run", "-1"],
  ["run", "1.5"],
  ["run", "1e2"],
  ["run", "01"],
  ["run", "9007199254740992"],
  ["run", "https://github.com/a/b/issues/1"],
  ["run", "42", "43"],
  ["run", "42", "--unknown"],
  ["run", "42", "--verbose=true"],
  ["run", "42", "--restart", "--restart"],
  ["other"],
  ["--version", "extra"],
  ["run", "--help", "--unknown"],
]) {
  test(`rejects invalid arguments: ${args.join(" ")}`, async () => {
    expect(() => parseArguments(args)).toThrow();
    const result = await invoke(args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error:");
    expect(result.stderr).toContain("Usage:");
  });
}

test("help and version work outside a checkout through an installed symlink", async () => {
  const linked = join(temporary, "one-piece");
  await symlink(launcher, linked);
  for (const args of [[], ["--help"], ["-h"], ["run", "--help"]]) {
    const result = await invoke(args, linked);
    expect(result.status).toBe(0);
    for (const word of [
      "issue-number",
      "--verbose",
      "--restart",
      "--no-attribution",
      "Ctrl+C",
      "foreground",
    ]) {
      expect(result.stdout).toContain(word);
    }
  }
  expect(await invoke(["--version"], linked)).toEqual({
    stdout: `${version}\n`,
    stderr: "",
    status: 0,
  });
});

test("run outside a checkout reports the obstacle before starting work", async () => {
  const result = await invoke([
    "run",
    "42",
    "--verbose",
    "--restart",
    "--no-attribution",
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Git checkout");
  expect(result.stderr).toContain("No work was started.");
});

test("launcher keeps checkout environment files out of the Bun process", async () => {
  // Use the production launcher with a probe entry point so the assertion observes
  // the environment inside Bun, rather than inferring it from CLI output.
  const installation = join(temporary, "installed factory");
  await mkdir(join(installation, "bin"), { recursive: true });
  await mkdir(join(installation, "src"));
  const probeLauncher = join(installation, "bin", "one-piece");
  await writeFile(probeLauncher, await Bun.file(launcher).text());
  await chmod(probeLauncher, 0o755);
  const marker = "ONE_PIECE_ENV_FILE_TEST_MARKER";
  await writeFile(
    join(installation, "src", "cli.ts"),
    `console.log(JSON.stringify({marker: process.env.${marker} ?? null, inherited: process.env.ONE_PIECE_INHERITED_TEST_MARKER}));`,
  );
  const checkout = join(temporary, "target checkout");
  await mkdir(checkout);
  const git = Bun.spawn(["git", "init", "--quiet", checkout]);
  expect(await git.exited).toBe(0);
  for (const name of [".env", ".env.local", ".env.development"]) {
    await writeFile(join(checkout, name), `${marker}=from-checkout\n`);
  }
  const env = { ...process.env, ONE_PIECE_INHERITED_TEST_MARKER: "from-shell" };
  delete env[marker as keyof typeof env];
  const child = Bun.spawn([probeLauncher], {
    cwd: checkout,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
    marker: null,
    inherited: "from-shell",
  });
  // Positive control: this fixture would expose the marker without the flag.
  const control = Bun.spawn(
    [process.execPath, join(installation, "src", "cli.ts")],
    { cwd: checkout, env, stdout: "pipe" },
  );
  expect(await control.exited).toBe(0);
  expect(JSON.parse(await new Response(control.stdout).text()).marker).toBe(
    "from-checkout",
  );
});
