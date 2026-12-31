import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runCommand } from "../src/command.ts";
import { readCommand } from "../src/github-command.ts";

const temporary = await mkdtemp(join(tmpdir(), "one-piece-command-"));
after(() => rm(temporary, { recursive: true, force: true }));

void test("reports a missing executable without leaking its path", async () => {
  await assert.rejects(
    readCommand(
      ["/nonexistent/PRIVATE_DIAGNOSTIC_TOKEN"],
      "Cannot read issue.",
    ),
    (error: Error) =>
      error.message.includes("Required executable is missing") &&
      !error.message.includes("PRIVATE_"),
  );
});

void test("reports timeouts distinctly from termination signals", async () => {
  await assert.rejects(
    readCommand(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      "Cannot read issue.",
      100,
    ),
    /timed out after 0\.1 seconds/,
  );
  await assert.rejects(
    readCommand(
      [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"],
      "Cannot read issue.",
    ),
    /terminated by signal SIGTERM/,
  );
});

void test("never runs an executable from the working directory", async () => {
  const bin = join(temporary, "bin");
  await mkdir(bin);
  for (const directory of [temporary, bin])
    await writeFile(join(directory, "git"), "#!/bin/sh\necho planted\n", {
      mode: 0o755,
    });
  const path = process.env.PATH;
  try {
    // Relative and empty entries are ignored, and no usable entry leaves the system's PATH.
    for (const value of [":/usr/bin:/bin", "bin:.:/usr/bin:/bin", "bin", ""]) {
      process.env.PATH = value;
      const version = await runCommand(["git", "--version"], "Git.", 10_000, {
        cwd: temporary,
        fail: (message) => new Error(message),
        classify: () => undefined,
      });
      assert.match(version, /^git version /);
    }
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});
