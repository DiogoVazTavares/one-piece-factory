// The integrated CLI with a shorter whole-run deadline, for the timeout trial only. Everything
// else is the CLI's own entry point: `deadline-entry.ts <milliseconds> run <issue> [options]`.
import { main } from "../../src/cli";

const [deadline, ...args] = Bun.argv.slice(2);
const deadlineMs = Number(deadline);
if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
  console.error(
    "Usage: deadline-entry.ts <milliseconds> run <issue-number> [options]",
  );
  process.exit(2);
}
process.exitCode = await main(args, { deadlineMs });
