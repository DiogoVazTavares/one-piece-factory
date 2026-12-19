import { expect, test } from "bun:test";
import { readCommand } from "../src/github-command";

test("reports a missing executable without leaking its path", async () => {
  await expect(
    readCommand(
      ["/nonexistent/PRIVATE_DIAGNOSTIC_TOKEN"],
      "Cannot read issue.",
    ),
  ).rejects.toThrow("Required executable is missing");
});

test("reports timeouts distinctly from termination signals", async () => {
  await expect(
    readCommand(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      "Cannot read issue.",
      100,
    ),
  ).rejects.toThrow("timed out after 0.1 seconds");
  await expect(
    readCommand(
      [process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"],
      "Cannot read issue.",
    ),
  ).rejects.toThrow("terminated by signal SIGTERM");
});
