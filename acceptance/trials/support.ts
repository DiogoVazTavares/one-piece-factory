// Shared helpers and types for the controlled trials.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const FACTORY = resolve(import.meta.dir, "../..");
export type Json = Record<string, unknown>;

type Result = { status: number; stdout: string; stderr: string };

export async function run(
  command: string[],
  options: {
    cwd?: string;
    input?: string;
    env?: Record<string, string | undefined>;
    allowFailure?: boolean;
  } = {},
): Promise<Result> {
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? FACTORY,
    env: options.env ?? process.env,
    stdin: options.input === undefined ? "ignore" : new Blob([options.input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0 && !options.allowFailure)
    throw new Error(
      `${command.slice(0, 4).join(" ")} failed (${status}): ${stderr.trim() || stdout.trim()}`,
    );
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

export const git = (cwd: string, ...args: string[]) =>
  run(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd }).then(
    (result) => result.stdout,
  );
export const gh = (...args: string[]) =>
  run(["gh", ...args]).then((result) => result.stdout);
export const ghJSON = async <T>(...args: string[]) =>
  JSON.parse(await gh(...args)) as T;
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));

export async function waitFor<T>(
  what: string,
  probe: () => T | null | Promise<T | null>,
  timeoutMs: number,
  intervalMs = 500,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(intervalMs);
  }
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJSON(path: string): Json | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Json;
  } catch {
    return null;
  }
}

/** The factory's run records for an issue, oldest first, with each verification attempt. */
export function runsFor(home: string, issue: number) {
  const directory = join(home, "runs");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .sort()
    .flatMap((id) => {
      const record = readJSON(join(directory, id, "run.json"));
      if (!record || (record.issue as Json | undefined)?.number !== issue)
        return [];
      const verifications = existsSync(join(directory, id, "verification"))
        ? readdirSync(join(directory, id, "verification"))
            .filter((name) => /^\d+\.json$/.test(name))
            .sort((a, b) => parseInt(a) - parseInt(b))
            .map((name) => readJSON(join(directory, id, "verification", name)))
            .filter((value): value is Json => value !== null)
        : [];
      return [{ record, verifications }];
    });
}

export type PullRequest = {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  draft: boolean;
  state: string;
  head: { ref: string; sha: string };
};
export type RunEvidence = { record: Json; verifications: Json[] };

export type Observation = {
  exit: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  runs: RunEvidence[];
  /** Runs created by this trial. */
  newRuns: RunEvidence[];
  pullRequests: PullRequest[];
  pullRequestsBefore: PullRequest[];
  remoteBranches: string[];
  codexCalls: string[][];
  ghCalls: string[][];
  processes: { name: string; pid: number; alive: boolean }[];
  workspaceExists: boolean | null;
  previous: {
    runId: string;
    updatedAt: string;
    commit: string;
    branchHead: string | null;
    workspaceExists: boolean;
  } | null;
  lostResponse: boolean;
  quotaInjected: boolean;
  interruptedPid: number | null;
};

export type Assertion = { check: string; passed: boolean; detail?: string };

export type Issue = { number: number; id: number; html_url: string };

/** Everything a trial may use: the disposable repository, trial storage and the fixture issues. */
export type Context = {
  root: string;
  repo: string;
  /** The maintainer's dirty checkout, where every run is submitted. */
  checkout: string;
  /** A separate clone for maintainer actions on the remote, so the checkout is never touched. */
  maintainer: string;
  factoryHome: string;
  codexHome: string;
  signedOutCodexHome: string;
  realCodex: string;
  realGh: string;
  model: string;
  effort: string;
  issues: Record<string, Issue>;
  duplicatePullRequest: string | null;
  template: string;
};

export type TrialContext = Context & {
  /** The trial's Codex shim directory: calls, process IDs and pause files. */
  shim: string;
  issue: Issue;
};
export type RunningContext = TrialContext & { exited: Promise<number> };

export type CodexShim = {
  mode: "passthrough" | "scripted" | "quota" | "unconfined-sandbox";
  first?: Turn;
  resume?: Turn;
};
export type CodexConfig = CodexShim & { realCodex: string; session: string };
export type Turn = {
  edits?: Record<string, string | null>;
  handoff?: unknown;
  pause?: string;
  sleepMs?: number;
};

export type CheckContext = Pick<
  TrialContext,
  "issue" | "issues" | "duplicatePullRequest"
>;

export type Trial = {
  id: string;
  /** Fixture key in fixture-map.json. */
  issue: string;
  scenario: string;
  expected: string;
  /** Live: nothing injected. Simulated: `simulated` names the injected fault. */
  mode: "live" | "simulated";
  simulated?: string;
  args?: string[];
  codex?: CodexShim | ((context: Context, issue: number) => CodexShim);
  gh?: { unreadableDependencies?: boolean; losePullRequestResponse?: boolean };
  /** Use a Codex home with no ChatGPT sign-in. */
  signedOut?: boolean;
  /** A shorter whole-run deadline than the CLI's 60 minutes. */
  deadlineMs?: number;
  interruptOnSession?: boolean;
  /** Maintainer actions while the run is in progress; returns their descriptions. */
  during?: (context: RunningContext) => Promise<string[]>;
  check: (observation: Observation, context: CheckContext) => Assertion[];
};
