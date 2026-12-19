// A GitHub CLI stand-in for controlled trials, launched as `gh-shim.ts <directory> <args...>` by
// a generated `gh` wrapper. It passes every call to the real GitHub CLI except the faults named
// in `<directory>/shim.json`:
//   unreadableDependencies  listing an issue's blocked-by dependencies fails with HTTP 404.
//   losePullRequestResponse the first draft request reaches GitHub, but its response is lost.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

type Config = {
  realGh: string;
  unreadableDependencies?: boolean;
  losePullRequestResponse?: boolean;
};

const [directory, ...args] = process.argv.slice(2);
if (!directory) process.exit(2);
const config = JSON.parse(
  readFileSync(join(directory, "shim.json"), "utf8"),
) as Config;
appendFileSync(
  join(directory, "calls.jsonl"),
  `${JSON.stringify({ at: new Date().toISOString(), args })}\n`,
);

if (
  config.unreadableDependencies &&
  args.some((arg) => arg.includes("/dependencies/blocked_by"))
) {
  appendFileSync(
    join(directory, "faults.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), fault: "unreadable dependencies" })}\n`,
  );
  console.error("gh: Not Found (HTTP 404)");
  process.exit(1);
}

const lost = join(directory, "lost-response");
const createsPullRequest =
  args.includes("POST") &&
  args.some((arg) => /^repos\/[^/]+\/[^/]+\/pulls$/.test(arg));
if (config.losePullRequestResponse && createsPullRequest && !existsSync(lost)) {
  // GitHub receives and acts on the request; the factory never sees the answer.
  const child = Bun.spawn([config.realGh, ...args], {
    cwd: process.cwd(),
    env: process.env,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  writeFileSync(
    lost,
    JSON.stringify({
      at: new Date().toISOString(),
      status,
      created:
        status === 0
          ? ((JSON.parse(stdout) as { html_url?: string }).html_url ?? null)
          : null,
    }),
  );
  appendFileSync(
    join(directory, "faults.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), fault: "lost pull request response" })}\n`,
  );
  console.error("error connecting to api.github.com: connection reset by peer");
  process.exit(1);
}

const child = Bun.spawn([config.realGh, ...args], {
  cwd: process.cwd(),
  env: process.env,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
