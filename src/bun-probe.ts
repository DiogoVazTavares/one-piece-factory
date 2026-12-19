// Bun 1.3 opens every directory from `/` down to its working directory when it starts. The
// sandbox cannot let it list `/Users` or the home directory without exposing their contents, so
// Bun loads no environment and cannot start package scripts there (#47). For repositories that
// use Bun, this harmless probe finds out before the factory spends any agent or check time.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  IsolationError,
  runRestricted,
  type ExecutionPolicy,
} from "./execution-policy";

const MARKERS = ["bun.lock", "bun.lockb", "bunfig.toml"];
const MAX_MANIFEST = 1024 * 1024;
const SCRIPT_OUTPUT = "one-piece-bun-script-ok";
const ISSUE = "https://github.com/DiogoVazTavares/one-piece-factory/issues/47";

async function regularFile(path: string) {
  return (await lstat(path).catch(() => null))?.isFile() ?? false;
}

/**
 * Whether the repository at `directory` uses Bun: a Bun lockfile or configuration, Bun as the
 * package manager or engine, or a package script that runs it. Symlinks are not followed, so a
 * link cannot make the factory read a file outside the repository.
 */
export async function usesBun(directory: string): Promise<boolean> {
  for (const marker of MARKERS)
    if (await regularFile(join(directory, marker))) return true;
  const manifest = join(directory, "package.json");
  const stats = await lstat(manifest).catch(() => null);
  if (!stats?.isFile() || stats.size > MAX_MANIFEST) return false;
  let data: unknown;
  try {
    data = JSON.parse(await readFile(manifest, "utf8"));
  } catch {
    return false;
  }
  if (typeof data !== "object" || data === null) return false;
  const { packageManager, engines, scripts } = data as Record<string, unknown>;
  if (typeof packageManager === "string" && /^bun@/.test(packageManager))
    return true;
  if (typeof engines === "object" && engines !== null && "bun" in engines)
    return true;
  if (typeof scripts === "object" && scripts !== null)
    return Object.values(scripts).some(
      (script) =>
        typeof script === "string" && /(^|[\s;&|(])bunx?\s/.test(`${script} `),
    );
  return false;
}

export type BunProbeResult = { name: string; passed: boolean };

/** The probes, in the order they run. Only fixed names enter the shell script. */
const PROBES = [
  "bun-available",
  "bun-environment",
  "bun-temporary-directory",
  "bun-package-script",
] as const;

const SCRIPT = `
probe() {
  name=$1; shift
  if "$@" >/dev/null 2>&1; then echo "$name passed"; else echo "$name failed"; fi
}
script_runs() { [ "$(bun --config=./bunfig.toml run --silent probe 2>/dev/null)" = "${SCRIPT_OUTPUT}" ]; }
if ! command -v bun >/dev/null 2>&1; then echo "bun-available failed"; exit 0; fi
echo "bun-available passed"
probe bun-environment bun --config=./bunfig.toml ./environment.js
probe bun-temporary-directory bun --config=./bunfig.toml test ./temporary.test.js
probe bun-package-script script_runs
`;

/**
 * Checks that Bun sees the private home and temporary directory, can create a temporary
 * directory from a test and can start a package script, all under the run's policy. Does
 * nothing for repositories that do not use Bun. The probe runs in a directory of its own inside
 * the workspace, so none of the repository's configuration or code is involved, and is removed
 * afterwards.
 */
export async function confirmBun(
  policy: ExecutionPolicy,
): Promise<BunProbeResult[]> {
  if (!(await usesBun(policy.workspace))) return [];
  const directory = join(
    policy.workspace,
    `.one-piece-bun-probe-${randomBytes(12).toString("hex")}`,
  );
  const home = JSON.stringify(policy.home);
  const tmp = JSON.stringify(policy.tmp);
  try {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "bunfig.toml"), "");
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({
        private: true,
        scripts: { probe: `echo ${SCRIPT_OUTPUT}` },
      }),
    );
    await writeFile(
      join(directory, "environment.js"),
      `import { tmpdir } from "node:os";
const tmp = ${tmp};
const ok = process.env.HOME === ${home} && process.env.TMPDIR === tmp &&
  (tmpdir() === tmp || tmpdir().startsWith(tmp + "/"));
process.exit(ok ? 0 : 1);
`,
    );
    await writeFile(
      join(directory, "temporary.test.js"),
      `import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("creates a private temporary directory", async () => {
  const path = await mkdtemp(join(tmpdir(), "one-piece-bun-"));
  expect(path.startsWith(${tmp} + "/")).toBe(true);
  await rm(path, { recursive: true });
});
`,
    );
    const outcome = await runRestricted(policy, ["/bin/sh", "-c", SCRIPT], {
      cwd: directory,
      timeoutMs: 60_000,
    });
    if (outcome.status !== 0 || outcome.timedOut)
      throw new IsolationError("The Bun probe did not complete.");
    const results = parse(outcome.stdout);
    const failed = results.filter((result) => !result.passed);
    if (failed.some((result) => result.name === "bun-available"))
      throw new IsolationError(
        "This repository uses Bun, but Bun is not on the sandbox's PATH. " +
          "Install Bun in ~/.bun or Homebrew, put it on PATH and resubmit. Nothing was run.",
      );
    if (failed.length)
      throw new IsolationError(
        `This repository uses Bun, but Bun cannot run inside the macOS sandbox (${failed
          .map((result) => `${result.name} failed`)
          .join(", ")}). ` +
          "Bun needs to list every directory above the workspace, such as /Users and your home directory, " +
          "and the sandbox cannot allow that without exposing their contents. Nothing was run. " +
          `Run this repository's tests and scripts with Node.js instead, or see ${ISSUE}.`,
      );
    return results;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Every expected probe must report exactly once, in order, unless Bun was missing. */
function parse(stdout: string): BunProbeResult[] {
  const invalid = new IsolationError(
    "The Bun probe returned incomplete or invalid results.",
  );
  const lines = stdout.replace(/\n$/, "").split("\n");
  const results = lines.map((line) => {
    const match = /^(\S+) (passed|failed)$/.exec(line);
    if (!match) throw invalid;
    return { name: match[1]!, passed: match[2] === "passed" };
  });
  const missing = results.length === 1 && results[0]!.passed === false;
  const expected = missing ? PROBES.slice(0, 1) : PROBES;
  if (
    results.length !== expected.length ||
    results.some((result, index) => result.name !== expected[index])
  )
    throw invalid;
  return results;
}
