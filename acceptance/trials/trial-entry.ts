// Run the integrated CLI with the trial's Codex stand-in and optional timeout.
import { main } from "../../src/cli";

const [codex, deadline, ...args] = Bun.argv.slice(2);
const deadlineMs = deadline ? Number(deadline) : undefined;
if (
  !codex ||
  (deadlineMs !== undefined &&
    (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0))
) {
  console.error(
    "Usage: trial-entry.ts <codex> <milliseconds or empty> run <issue-number> [options]",
  );
  process.exit(2);
}
process.exitCode = await main(args, {
  codex,
  ...(deadlineMs === undefined ? {} : { deadlineMs }),
});
