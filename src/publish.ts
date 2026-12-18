// Publication of a verified candidate as one linked GitHub draft. Immediately before pushing, the
// factory reads the issue again, confirms the exact verified commit and checks whether the default
// branch moved. It pushes only that commit to the candidate branch, opens or finds exactly one
// draft for it, and reports what it confirmed. A response that may have been lost is reconciled
// against GitHub before anything is retried, so a retry cannot create a second branch or draft.
// The factory never merges, never rebases and never waits for CI.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "./command";
import { EligibilityError, readIssueComments, recheckIssue, type EligibleIssue, type IssueComment, type IssueSnapshot } from "./eligibility";
import { factoryGit } from "./factory-git";
import { githubFailure } from "./github-command";
import { parseHandoff } from "./handoff";
import { printableLine } from "./printable";
import type { Progress } from "./progress";
import {
  agentDirectory, canonical, factoryHome, loadRun, runPaths, saveRun, WorkspaceError,
  type FailedRun, type PublishedRun, type ReadyRun, type RunRecord,
} from "./run-store";
import { checkpoint, currentSupervisor, RunStopped, stepFailure } from "./supervisor";
import { currentVerification, verifiedCommit, type Execution, type TestRun, type Verification } from "./verify";
import { comparisonText } from "./verification-evidence";
import { confirmPushRemote, defaultBranch } from "./workspace";

/** Publication was refused or could not be confirmed. The run record holds the details. */
export class PublicationError extends Error {
  constructor(message: string, readonly runId: string, readonly recordPath: string, readonly step: string,
    readonly lastCompletedStep: string, readonly workspace: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** A failure talking to GitHub or Git while publishing, before it is tied to a step. */
class PublishStepError extends Error {}

type Repository = EligibleIssue["repository"];

export type PullRequest = {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headRef: string;
  headSha: string;
  /** The repository the head branch lives in, or null if it was deleted. */
  headRepository: string | null;
  baseRef: string;
};

export type CiState = {
  state: "none" | "pending" | "passing" | "failing" | "unknown";
  total: number;
  pending: number;
  failing: number;
};

/** Everything publication asks of GitHub. Tests replace it; the default uses the GitHub CLI. */
export type GitHub = {
  recheckIssue(repository: Repository, number: number): Promise<{ snapshot: IssueSnapshot; activePullRequests: string[] }>;
  readComments(repository: Repository, number: number): Promise<IssueComment[]>;
  /** Every pull request, in any state, whose head is `branch` in `repository`. Can lag just after a change. */
  pullRequestsForBranch(repository: Repository, branch: string): Promise<PullRequest[]>;
  pullRequest(repository: Repository, number: number): Promise<PullRequest>;
  createDraft(repository: Repository, request: { title: string; body: string; head: string; base: string }, scratch: string): Promise<PullRequest>;
  /** Issues the pull request will close, as `owner/name#number`. */
  closingIssues(repository: Repository, number: number): Promise<string[]>;
  ciState(repository: Repository, commit: string): Promise<CiState>;
};

export type PublishOptions = {
  home?: string;
  now?: () => Date;
  progress?: Progress;
  /** `--no-attribution`: omit the factory footer for this run, whatever the preferences say. */
  noAttribution?: boolean;
  github?: GitHub;
  /** Pause between looks at GitHub when reconciling an uncertain request. Tests use 0. */
  reconcileDelayMs?: number;
};

export type Cleanup = { removed: boolean; detail: string };

export type PublicationResult = {
  run: PublishedRun;
  record: string;
  pullRequest: { number: number; url: string };
  /** Whether the branch or the draft already existed from an earlier response and was reused. */
  reconciled: { push: boolean; pullRequest: boolean };
  testedBase: string;
  currentBase: string;
  /** Whether GitHub reports that the draft will close the issue. */
  linked: boolean;
  ci: CiState;
  cleanup: Cleanup;
  elapsedMs: number;
};

// GitHub CLI

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as ObjectValue;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected an array");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Expected text");
  return value;
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Expected a count");
  return value;
}

async function ghJSON(args: string[], obstacle: string): Promise<unknown> {
  const output = await runCommand(["gh", ...args], obstacle, 60_000, { fail: message => new PublishStepError(message), classify: githubFailure });
  try { return JSON.parse(output); } catch { throw new PublishStepError(`${obstacle} GitHub returned invalid JSON.`); }
}

/** Reads one pull request from the REST API. */
export function parsePullRequest(value: unknown): PullRequest {
  const data = object(value);
  const head = object(data.head);
  const base = object(data.base);
  const state = data.merged_at ? "merged" : text(data.state);
  if (!["open", "closed", "merged"].includes(state)) throw new Error("Unknown pull request state");
  const number = count(data.number);
  if (number === 0) throw new Error("Invalid pull request number");
  return {
    number, url: text(data.html_url), state: state as PullRequest["state"], draft: data.draft === true,
    headRef: text(head.ref), headSha: text(head.sha), baseRef: text(base.ref),
    headRepository: head.repo ? text(object(head.repo).full_name) : null,
  };
}

const CLOSING_QUERY = `query($owner:String!,$name:String!,$number:Int!) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$number) {
      closingIssuesReferences(first:50) { nodes { number repository { nameWithOwner } } }
    }
  }
}`;

export function githubCLI(): GitHub {
  return {
    recheckIssue,
    readComments: readIssueComments,
    async pullRequestsForBranch(repository, branch) {
      const [owner] = repository.nameWithOwner.split("/");
      const obstacle = `Cannot list pull requests for branch ${branch}. Check repository access and retry.`;
      const query = `head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&per_page=100`;
      const pages = await ghJSON(["api", "--hostname", repository.host, `repos/${repository.nameWithOwner}/pulls?${query}`, "--paginate", "--slurp"], obstacle);
      try {
        return array(pages).flatMap(page => array(page).map(parsePullRequest));
      } catch {
        throw new PublishStepError(`${obstacle} GitHub returned an unexpected response.`);
      }
    },
    async pullRequest(repository, number) {
      const obstacle = `Cannot read pull request #${number}.`;
      const data = await ghJSON(["api", "--hostname", repository.host, `repos/${repository.nameWithOwner}/pulls/${number}`], obstacle);
      try { return parsePullRequest(data); } catch { throw new PublishStepError(`${obstacle} GitHub returned an unexpected response.`); }
    },
    async createDraft(repository, request, scratch) {
      const obstacle = "Cannot open the draft pull request.";
      // The request travels in a file: the body can be long and must not be parsed as options.
      const input = join(scratch, "pull-request.json");
      await writeFile(input, JSON.stringify({ ...request, draft: true, maintainer_can_modify: true }), { mode: 0o600 });
      try {
        const data = await ghJSON(["api", "--hostname", repository.host, "--method", "POST", `repos/${repository.nameWithOwner}/pulls`, "--input", input], obstacle);
        try { return parsePullRequest(data); } catch { throw new PublishStepError(`${obstacle} GitHub returned an unexpected response.`); }
      } finally {
        await rm(input, { force: true });
      }
    },
    async closingIssues(repository, number) {
      const [owner, name] = repository.nameWithOwner.split("/");
      const obstacle = "Cannot read the issues the draft will close.";
      const response = await ghJSON(["api", "--hostname", repository.host, "graphql", "-f", `query=${CLOSING_QUERY}`,
        "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`], obstacle);
      try {
        if (!response || typeof response !== "object") throw new Error("Expected an object");
        if ((response as ObjectValue).errors !== undefined) throw new Error("GraphQL errors");
        const nodes = array(object(object(object(object((response as ObjectValue).data).repository).pullRequest).closingIssuesReferences).nodes);
        return nodes.map(node => `${text(object(object(node).repository).nameWithOwner)}#${count(object(node).number)}`);
      } catch {
        throw new PublishStepError(`${obstacle} GitHub returned an unexpected response.`);
      }
    },
    async ciState(repository, commit) {
      const api = ["api", "--hostname", repository.host];
      const obstacle = "Cannot read the CI state.";
      const runs = await ghJSON([...api, `repos/${repository.nameWithOwner}/commits/${commit}/check-runs?per_page=100`], obstacle);
      const statuses = await ghJSON([...api, `repos/${repository.nameWithOwner}/commits/${commit}/status`], obstacle);
      try {
        return summarizeCi(
          array(object(runs).check_runs).map(entry => ({ status: text(object(entry).status), conclusion: object(entry).conclusion ?? null })),
          array(object(statuses).statuses).map(entry => text(object(entry).state)),
        );
      } catch {
        throw new PublishStepError(`${obstacle} GitHub returned an unexpected response.`);
      }
    },
  };
}

const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);

/** One summary of check runs and commit statuses, as GitHub reported them at one moment. */
export function summarizeCi(runs: { status: string; conclusion: unknown }[], statuses: string[]): CiState {
  const total = runs.length + statuses.length;
  const pending = runs.filter(run => run.status !== "completed").length + statuses.filter(state => state === "pending").length;
  const failing = runs.filter(run => run.status === "completed" && FAILING.has(String(run.conclusion))).length
    + statuses.filter(state => state === "failure" || state === "error").length;
  const state = total === 0 ? "none" : failing > 0 ? "failing" : pending > 0 ? "pending" : "passing";
  return { state, total, pending, failing };
}

export function ciText(ci: CiState) {
  switch (ci.state) {
    case "unknown": return "unknown (GitHub did not report it)";
    case "none": return "no checks reported yet";
    case "pending": return `pending (${ci.pending} of ${ci.total} still running)`;
    case "failing": return `failing (${ci.failing} of ${ci.total} failed${ci.pending ? `, ${ci.pending} still running` : ""})`;
    case "passing": return `passing (${ci.total} of ${ci.total})`;
  }
}

// Preferences

/**
 * Whether the draft carries the factory footer. Later settings win: the default (on), the global
 * preference, the repository preference, then `--no-attribution` for the run. Preferences live in
 * `config.json` in the factory home, never in the target repository:
 * `{ "attribution": false, "repositories": { "github.com/owner/name": { "attribution": true } } }`.
 */
export async function attributionPreference(home: string, repository: Repository, noAttribution = false): Promise<boolean> {
  if (noAttribution) return false;
  const file = join(home, "config.json");
  let config: unknown;
  try {
    config = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return true;
    throw new PublishStepError(`Cannot read the factory preferences in ${file}. Fix or remove it.`);
  }
  const invalid = () => new PublishStepError(`The factory preferences in ${file} are invalid: "attribution" must be true or false, and "repositories" an object keyed by host/owner/name.`);
  const setting = (value: unknown) => {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw invalid();
    return value;
  };
  if (!config || typeof config !== "object" || Array.isArray(config)) throw invalid();
  const { attribution, repositories } = config as ObjectValue;
  let preference = setting(attribution) ?? true;
  if (repositories !== undefined) {
    if (!repositories || typeof repositories !== "object" || Array.isArray(repositories)) throw invalid();
    const key = `${repository.host}/${repository.nameWithOwner}`.toLowerCase();
    for (const [name, entry] of Object.entries(repositories)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid();
      const value = setting((entry as ObjectValue).attribution);
      if (name.toLowerCase() === key && value !== undefined) preference = value;
    }
  }
  return preference;
}

// The pull request body

/** An inline code span that survives any backticks inside it. */
function code(value: string) {
  const line = printableLine(value);
  const longest = Math.max(0, ...[...line.matchAll(/`+/g)].map(match => match[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

const short = (commit: string) => commit.slice(0, 12);

function observed(execution: Execution | null) {
  if (!execution) return "not run";
  if (execution.timedOut) return "timed out";
  return execution.signal ? `stopped by signal ${execution.signal}` : `exit ${execution.status}`;
}

function testRunText(run: TestRun, expected: string) {
  const result = run.result === expected ? (run.result === "reproduced" ? "failed as expected" : "passed") : run.result.replace(/-/g, " ");
  return `${result} (${observed(run.execution)})`;
}

/** Whether the body already closes the issue with a keyword GitHub recognizes. */
export function closesIssue(body: string, repository: Repository, number: number) {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const targets = [`#${number}`, `${escape(repository.nameWithOwner)}#${number}`, `${escape(repository.url)}/issues/${number}`].join("|");
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+(?:${targets})(?![\\w/])`, "i").test(body);
}

const BODY_LIMIT = 65_000;

export type BodyInput = {
  runId: string;
  repository: Repository;
  issue: number;
  /** The agent's suggested description, written to the repository's conventions. */
  agentBody: string;
  verification: Verification;
  baseBranch: string;
  currentBase: string;
  attribution: boolean;
};

/**
 * The agent's description followed by the factory's own account: the checks it ran, what remains
 * unverified, the agent's risks and the review status. A newer default branch is disclosed and
 * never presented as tested.
 */
export function pullRequestBody(input: BodyInput): string {
  const { verification, repository, issue } = input;
  const advanced = input.currentBase !== verification.base;
  const lines: string[] = [];
  const add = (...entries: string[]) => lines.push(...entries);

  add("## Independent verification", "",
    `The factory ran these checks itself, in clean copies of commit ${code(verification.candidate)}, against base ${code(verification.base)} on ${code(input.baseBranch)}. They are separate from the agent's own account above.`, "");
  const { regression } = verification;
  if (regression) {
    add(`- Regression test ${code(regression.test)} (${code(regression.command)}): ${testRunText(regression.base, "reproduced")} on the original code with only the test changes; ${testRunText(regression.candidate, "passed")} on the candidate.`);
  }
  for (const check of verification.checks) {
    const base = check.comparison ? `; on the original code: ${observed(check.baseExecution)}, ${comparisonText[check.comparison]}` : "";
    add(`- ${check.kind === "acceptance" ? "Acceptance" : "Repository"} check ${code(check.command)}: ${check.result.replace(/-/g, " ")} (${observed(check.execution)})${base}.`);
  }
  if (advanced) {
    add("", `> [!NOTE]`, `> ${code(input.baseBranch)} advanced to ${code(input.currentBase)} after the base was recorded. The candidate merges onto it without conflicts, but these checks ran against ${code(verification.base)} only. Nothing was rebased.`);
  }

  add("", "### Not independently verified", "",
    "- Behavior the checks above do not exercise.",
    "- The agent's own evidence and self-review.");
  if (advanced) add(`- The candidate combined with the newer ${code(input.baseBranch)}.`);

  add("", "### Risks reported by the agent", "");
  if (verification.agent.risks.length) for (const risk of verification.agent.risks) add(`- ${printableLine(risk)}`);
  else add("- None reported.");

  add("", "### Review status", "",
    "Self-reviewed by the agent only. No independent review has taken place. CI results are not part of this verification. This draft awaits maintainer review.");
  if (input.attribution) add("", "---", `<sub>Opened by One Piece Factory · run ${code(input.runId)}</sub>`);
  const factory = lines.join("\n");

  const closing = closesIssue(input.agentBody, repository, issue) ? "" : `\n\nCloses #${issue}`;
  let agent = input.agentBody.trim();
  const room = BODY_LIMIT - factory.length - closing.length - 200;
  if (agent.length > room) agent = `${agent.slice(0, Math.max(0, room))}\n\n_(Description shortened by the factory to fit GitHub's limit.)_`;
  return `${agent}${closing}\n\n${factory}\n`;
}

// Publication

/** What changed in the issue since the agent was given it. Empty when nothing material did. */
export function requirementChanges(before: IssueSnapshot, after: IssueSnapshot, seen: IssueComment[], current: IssueComment[]): string[] {
  const changes: string[] = [];
  if (before.title !== after.title) changes.push("its title changed");
  if ((before.body ?? "") !== (after.body ?? "")) changes.push("its description changed");
  const urls = (snapshot: IssueSnapshot) => snapshot.dependencies.map(dependency => dependency.url).sort().join("\n");
  if (urls(before) !== urls(after)) changes.push("its dependencies changed");
  const key = (comment: IssueComment) => JSON.stringify([comment.author, comment.createdAt, comment.body]);
  const known = new Set(seen.map(key));
  const added = current.filter(comment => !known.has(key(comment))).length;
  const removed = seen.length - current.filter(comment => known.has(key(comment))).length;
  if (added) changes.push(`${added} ${added === 1 ? "comment was" : "comments were"} added or edited`);
  if (removed > 0 && !added) changes.push(`${removed} ${removed === 1 ? "comment was" : "comments were"} removed`);
  return changes;
}

async function readSeenComments(file: string): Promise<IssueComment[]> {
  try {
    const data: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(data) || !data.every(entry => entry && typeof entry === "object" && typeof (entry as IssueComment).body === "string")) throw new Error("invalid");
    return data as IssueComment[];
  } catch {
    throw new PublishStepError("Cannot read the issue comments the agent was given, so changes to the requirements cannot be ruled out.");
  }
}

function git(cwd: string, args: string[], obstacle: string, timeoutMs = 60_000) {
  return factoryGit(args, obstacle, timeoutMs, {
    cwd, env: { LC_ALL: "C" }, fail: message => new PublishStepError(message), classify: () => undefined,
  });
}

async function remoteBranch(run: ReadyRun, branch: string): Promise<string | null> {
  const { remote } = run.base;
  const output = await git(run.checkout, ["ls-remote", "--heads", remote, `refs/heads/${branch}`], `Cannot read branch ${branch} on remote ${remote}.`);
  const line = output.split("\n").find(entry => entry.split("\t")[1] === `refs/heads/${branch}`);
  return line?.split("\t")[0] ?? null;
}

/**
 * Runs a remote action at most twice. After any failure, `reconcile` asks the remote whether the
 * action took effect anyway, looking several times because listings can lag. Only if it plainly
 * did not is the action tried again.
 */
async function reconciled<T>(description: string, action: () => Promise<T>, reconcile: () => Promise<T | null>, delayMs: number): Promise<{ value: T; reconciled: boolean }> {
  const supervisor = currentSupervisor();
  const attempt = () => supervisor ? supervisor.remoteEffect(description, action) : action();
  let failure: unknown;
  for (let tries = 0; tries < 2; tries++) {
    checkpoint();
    try {
      return { value: await attempt(), reconciled: false };
    } catch (error) {
      if (error instanceof RunStopped || supervisor?.stopped) throw error;
      failure = error;
    }
    for (let look = 0; look < 3; look++) {
      if (look > 0) await Bun.sleep(delayMs);
      checkpoint();
      const existing = await reconcile();
      if (existing !== null) return { value: existing, reconciled: true };
    }
  }
  throw failure;
}

async function removeWorkspace(run: ReadyRun, commit: string): Promise<Cleanup> {
  const workspace = run.workspace.path;
  try {
    const status = await git(workspace, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], "Cannot read the workspace status.");
    if (status.trim()) return { removed: false, detail: `retained ${workspace}: it has changes that were not published` };
    const head = (await git(workspace, ["rev-parse", "--verify", "HEAD"], "Cannot read the workspace HEAD.")).trim();
    if (head !== commit) return { removed: false, detail: `retained ${workspace}: its HEAD is not the published commit` };
    await git(run.checkout, ["worktree", "remove", "--", workspace], "Cannot remove the workspace.", 120_000);
  } catch (error) {
    if (error instanceof RunStopped) throw error;
    return { removed: false, detail: `retained ${workspace}: ${error instanceof Error ? error.message : "removal failed"}` };
  }
  return { removed: true, detail: `removed ${workspace}` };
}

/**
 * Publishes the run's verified commit as one draft pull request linked to its issue. Stops before
 * pushing if the issue closed, gained a blocker, changed its requirements or already has other
 * active work, if the candidate is no longer the verified commit or if it conflicts with a newer
 * default branch. Removes the workspace only when it is clean and fully published.
 */
export async function publishCandidate(runId: string, options: PublishOptions = {}): Promise<PublicationResult> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress;
  const github = options.github ?? githubCLI();
  const home = await canonical(options.home ?? factoryHome());
  const paths = runPaths(home, runId);
  const loaded = await loadRun(runId, { home });
  let step = "confirming the verified commit";
  const advance = (next: string) => { step = next; checkpoint(); };
  let lastCompletedStep = loaded.lastCompletedStep;
  let pushed: string | null = null;
  let opened: PullRequest | null = null;
  const fail = (message: string) => new PublishStepError(message);
  const delayMs = options.reconcileDelayMs ?? 2_000;
  const latestRef = `refs/one-piece/runs/${runId}/latest`;
  try {
    checkpoint();
    progress?.step("Rechecking the issue, the verified commit and the default branch before publishing");
    const commit = await verifiedCommit(runId, { home });
    const run = await loadRun(runId, { home });
    if (run.state !== "ready" || !run.candidate) throw fail(`Run ${runId} is not ready to publish.`);
    const verification = await currentVerification(run, { home });
    if (verification?.outcome !== "verified" || verification.candidate !== commit) throw fail(`Run ${runId} has no current verification for commit ${commit}.`);
    const { branch } = run.candidate;
    const { repository } = run;
    const issueNumber = run.issue.number;
    const attribution = await attributionPreference(home, repository, options.noAttribution);

    advance("rechecking the issue");
    const before = JSON.parse(await readFile(paths.snapshot, "utf8")) as IssueSnapshot;
    const seen = await readSeenComments(paths.comments);
    const fresh = await github.recheckIssue(repository, issueNumber).catch((error: unknown) => {
      if (error instanceof EligibilityError) throw fail(`The issue is no longer eligible: ${error.message}`);
      throw error;
    });
    const changes = requirementChanges(before, fresh.snapshot, seen, await github.readComments(repository, issueNumber));
    if (changes.length) {
      throw fail(`The issue changed after the agent started: ${changes.join("; ")}. The verified work may no longer match the requirements. Review the issue, then restart.`);
    }

    advance("checking the default branch");
    const { remote, branch: baseBranch } = run.base;
    await confirmPushRemote(run.checkout, remote, repository);
    if (await defaultBranch(run.checkout, remote) !== baseBranch) throw fail(`The default branch of remote ${remote} is no longer ${baseBranch}.`);
    await git(run.checkout, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=", remote, `+refs/heads/${baseBranch}:${latestRef}`],
      `Cannot fetch ${baseBranch} from remote ${remote}.`, 120_000);
    const currentBase = (await git(run.checkout, ["rev-parse", "--verify", `${latestRef}^{commit}`], "Cannot resolve the current default branch.")).trim();
    if (currentBase !== run.base.commit) {
      progress?.step(`${baseBranch} advanced since verification: checking that the candidate still merges`);
      // merge-tree writes only objects. It fails on any conflict, or if a merge driver would be needed.
      await git(run.workspace.path, ["merge-tree", "--write-tree", "--no-messages", currentBase, commit], "", 120_000).catch(() => {
        throw fail(`${baseBranch} advanced from ${run.base.commit} to ${currentBase}, and the verified commit ${commit} does not merge onto it without conflicts. Nothing was rebased or pushed.`);
      });
    }
    lastCompletedStep = "rechecked eligibility before publishing";

    advance("checking existing pull requests");
    const existing = await github.pullRequestsForBranch(repository, branch);
    const ours = existing.filter(pr => pr.headRepository?.toLowerCase() === repository.nameWithOwner.toLowerCase() && pr.headRef === branch);
    const finished = ours.find(pr => pr.state !== "open");
    if (finished) throw fail(`Pull request ${finished.url} for branch ${branch} is already ${finished.state}. Nothing was pushed.`);
    const moved = ours.find(pr => pr.headSha !== commit);
    if (moved) throw fail(`Pull request ${moved.url} for branch ${branch} points at ${moved.headSha}, not the verified commit ${commit}. Nothing was pushed.`);
    const others = fresh.activePullRequests.filter(url => !ours.some(pr => pr.url === url));
    if (others.length) throw fail(`Another active pull request now references the issue: ${others.join(", ")}. Review it before publishing. Nothing was pushed.`);
    const atRemote = await remoteBranch(run, branch);
    if (atRemote !== null && atRemote !== commit) throw fail(`Branch ${branch} already exists on remote ${remote} at ${atRemote}, not the verified commit. Nothing was overwritten.`);

    advance("pushing the verified branch");
    progress?.step(`Pushing the verified commit to ${branch}`);
    let pushReconciled = atRemote === commit;
    if (!pushReconciled) {
      // An empty lease requires the remote branch to be absent: nothing can be overwritten. Git also
      // records the pushed branch as the checkout's remote-tracking ref, as any push would.
      const push = await reconciled(`push of ${branch} to remote ${remote}`,
        () => git(run.checkout, ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=refs/heads/${branch}:`,
          "--", remote, `${commit}:refs/heads/${branch}`], `Cannot push ${branch} to remote ${remote}.`, 180_000),
        async () => {
          const now = await remoteBranch(run, branch);
          if (now !== null && now !== commit) throw fail(`Branch ${branch} appeared on remote ${remote} at ${now}, not the verified commit. Nothing was overwritten.`);
          return now === commit ? "" : null;
        }, delayMs);
      pushReconciled = push.reconciled;
    }
    if (await remoteBranch(run, branch) !== commit) throw fail(`Could not confirm that branch ${branch} on remote ${remote} points at the verified commit.`);
    pushed = branch;
    lastCompletedStep = "pushed the verified branch";
    await saveRun<ReadyRun>(home, { ...run, lastCompletedStep }, now);

    advance("opening the draft pull request");
    const findOurs = async () => {
      const open = (await github.pullRequestsForBranch(repository, branch))
        .filter(pr => pr.headRepository?.toLowerCase() === repository.nameWithOwner.toLowerCase() && pr.headRef === branch && pr.state === "open");
      if (open.length > 1) throw fail(`Several open pull requests use branch ${branch}: ${open.map(pr => pr.url).join(", ")}.`);
      return open[0] ?? null;
    };
    let pullRequest = ours.find(pr => pr.state === "open") ?? null;
    let prReconciled = pullRequest !== null;
    if (!pullRequest) {
      progress?.step("Opening the draft pull request");
      const handoff = await readFile(join(agentDirectory(home, runId, !!run.correction), "result.json"), "utf8").then(data => parseHandoff(JSON.parse(data)), () => null);
      if (handoff?.outcome !== "change") throw fail("Cannot read the agent's suggested pull request content.");
      const { title, body: agentBody } = handoff.pullRequest;
      const body = pullRequestBody({ runId, repository, issue: issueNumber, agentBody, verification, baseBranch, currentBase, attribution });
      const created = await reconciled(`draft pull request for ${branch}`,
        () => github.createDraft(repository, { title, body, head: branch, base: baseBranch }, paths.directory),
        findOurs, delayMs);
      pullRequest = created.value;
      prReconciled = created.reconciled;
    }
    opened = pullRequest;
    lastCompletedStep = prReconciled ? "found the existing draft pull request" : "opened the draft pull request";

    advance("confirming the draft pull request");
    // Reading the draft by number is current even when the branch listing still lags.
    const confirmed = await github.pullRequest(repository, pullRequest.number);
    const duplicates = (await github.pullRequestsForBranch(repository, branch))
      .filter(pr => pr.state === "open" && pr.headRef === branch && pr.number !== confirmed.number);
    if (confirmed.state !== "open" || confirmed.headRef !== branch || confirmed.headRepository?.toLowerCase() !== repository.nameWithOwner.toLowerCase()) {
      throw fail(`Pull request ${confirmed.url} is not an open pull request from branch ${branch}.`);
    }
    if (duplicates.length) throw fail(`More than one open pull request uses branch ${branch}: ${[confirmed, ...duplicates].map(pr => pr.url).join(", ")}.`);
    if (!confirmed.draft) throw fail(`Pull request ${confirmed.url} is not a draft. The factory does not change it.`);
    if (confirmed.headSha !== commit) throw fail(`Pull request ${confirmed.url} points at ${confirmed.headSha}, not the verified commit ${commit}.`);
    if (confirmed.baseRef !== baseBranch) throw fail(`Pull request ${confirmed.url} targets ${confirmed.baseRef}, not ${baseBranch}.`);
    const target = `${repository.nameWithOwner}#${issueNumber}`.toLowerCase();
    const linked = await github.closingIssues(repository, confirmed.number)
      .then(issues => issues.some(issue => issue.toLowerCase() === target), () => false);
    const publication = {
      branch, commit, pullRequest: { number: confirmed.number, url: confirmed.url },
      testedBase: run.base.commit, currentBase, attribution, publishedAt: now().toISOString(), workspaceRemoved: false,
    };
    lastCompletedStep = "confirmed the draft pull request";
    let published = await saveRun<PublishedRun>(home, { ...run, state: "published", lastCompletedStep, publication }, now);

    // Reporting and tidying after confirmation never undoes the publication.
    step = "reading the CI state";
    const ci = await github.ciState(repository, commit).catch((error: unknown): CiState => {
      if (error instanceof RunStopped) throw error;
      return { state: "unknown", total: 0, pending: 0, failing: 0 };
    });
    step = "cleaning up the workspace";
    const cleanup = await removeWorkspace(run, commit);
    await git(run.checkout, ["update-ref", "-d", latestRef], "").catch(() => undefined);
    if (cleanup.removed) {
      await git(run.checkout, ["update-ref", "-d", run.base.ref], "").catch(() => undefined);
      published = await saveRun<PublishedRun>(home, { ...published, publication: { ...publication, workspaceRemoved: true }, lastCompletedStep: "removed the published workspace" }, now);
    }
    progress?.step(`Draft pull request ready: ${confirmed.url}`);
    return {
      run: published, record: paths.record, pullRequest: publication.pullRequest,
      reconciled: { push: pushReconciled, pullRequest: prReconciled },
      testedBase: run.base.commit, currentBase, linked, ci, cleanup,
      elapsedMs: now().getTime() - Date.parse(run.createdAt),
    };
  } catch (error) {
    const known = error instanceof PublishStepError || error instanceof WorkspaceError || error instanceof EligibilityError || error instanceof RunStopped;
    let reason = known ? (error as Error).message : "Publication stopped unexpectedly.";
    if (opened) reason += ` Draft pull request ${opened.url} exists for the verified commit.`;
    else if (pushed) reason += ` Branch ${pushed} was pushed at the verified commit; no draft pull request was confirmed.`;
    const failure = stepFailure(step, error, reason);
    await git(loaded.checkout, ["update-ref", "-d", latestRef], "").catch(() => undefined);
    const latest: RunRecord | null = await loadRun(runId, { home }).catch(() => null);
    if (latest?.state === "ready") {
      await saveRun<FailedRun>(home, { ...latest, state: "failed", failure, lastCompletedStep }, now).catch(() => undefined);
    }
    throw new PublicationError(failure.reason, runId, paths.record, step, lastCompletedStep, loaded.workspace.path, { cause: error });
  }
}
