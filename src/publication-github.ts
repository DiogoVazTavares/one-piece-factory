import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "./command.ts";
import {
  readIssueComments,
  recheckIssue,
  type EligibleIssue,
  type IssueComment,
  type IssueSnapshot,
} from "./eligibility.ts";
import { githubFailure } from "./github-command.ts";

export class GitHubError extends Error {}
/** GitHub explicitly refused the request before creating a draft. */
export class DraftRejected extends GitHubError {}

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
  recheckIssue(
    repository: Repository,
    number: number,
  ): Promise<{ snapshot: IssueSnapshot; activePullRequests: string[] }>;
  readComments(repository: Repository, number: number): Promise<IssueComment[]>;
  /** Every pull request, in any state, whose head is `branch` in `repository`. Can lag just after a change. */
  pullRequestsForBranch(
    repository: Repository,
    branch: string,
  ): Promise<PullRequest[]>;
  pullRequest(repository: Repository, number: number): Promise<PullRequest>;
  createDraft(
    repository: Repository,
    request: { title: string; body: string; head: string; base: string },
    scratch: string,
  ): Promise<PullRequest>;
  /** Issues the pull request will close, as `owner/name#number`. */
  closingIssues(repository: Repository, number: number): Promise<string[]>;
  ciState(repository: Repository, commit: string): Promise<CiState>;
};

// GitHub CLI

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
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
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Expected a count");
  return value;
}

async function ghJSON(args: string[], obstacle: string): Promise<unknown> {
  const output = await runCommand(["gh", ...args], obstacle, 60_000, {
    fail: (message) => new GitHubError(message),
    classify(stderr) {
      // Transport failures and server errors can arrive after GitHub committed the draft.
      if (
        args.includes("POST") &&
        /\(HTTP (?:400|401|403|404|422|429)\)\s*$/.test(stderr)
      ) {
        throw new DraftRejected(
          `${obstacle} ${githubFailure(stderr) ?? "GitHub rejected the request."}`,
        );
      }
      return githubFailure(stderr);
    },
  });
  try {
    return JSON.parse(output);
  } catch {
    throw new GitHubError(`${obstacle} GitHub returned invalid JSON.`);
  }
}

/** Reads one pull request from the REST API. */
export function parsePullRequest(value: unknown): PullRequest {
  const data = object(value);
  const head = object(data.head);
  const base = object(data.base);
  const state = data.merged_at ? "merged" : text(data.state);
  if (!["open", "closed", "merged"].includes(state))
    throw new Error("Unknown pull request state");
  const number = count(data.number);
  if (number === 0) throw new Error("Invalid pull request number");
  return {
    number,
    url: text(data.html_url),
    state: state as PullRequest["state"],
    draft: data.draft === true,
    headRef: text(head.ref),
    headSha: text(head.sha),
    baseRef: text(base.ref),
    headRepository: head.repo ? text(object(head.repo).full_name) : null,
  };
}

const CLOSING_QUERY = `query($owner:String!,$name:String!,$number:Int!) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$number) {
      closingIssuesReferences(first:100) { nodes { number repository { nameWithOwner } } }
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
      const pages = await ghJSON(
        [
          "api",
          "--hostname",
          repository.host,
          `repos/${repository.nameWithOwner}/pulls?${query}`,
          "--paginate",
          "--slurp",
        ],
        obstacle,
      );
      try {
        return array(pages).flatMap((page) =>
          array(page).map(parsePullRequest),
        );
      } catch {
        throw new GitHubError(
          `${obstacle} GitHub returned an unexpected response.`,
        );
      }
    },
    async pullRequest(repository, number) {
      const obstacle = `Cannot read pull request #${number}.`;
      const data = await ghJSON(
        [
          "api",
          "--hostname",
          repository.host,
          `repos/${repository.nameWithOwner}/pulls/${number}`,
        ],
        obstacle,
      );
      try {
        return parsePullRequest(data);
      } catch {
        throw new GitHubError(
          `${obstacle} GitHub returned an unexpected response.`,
        );
      }
    },
    async createDraft(repository, request, scratch) {
      const obstacle = "Cannot open the draft pull request.";
      // The request travels in a file: the body can be long and must not be parsed as options.
      const input = join(scratch, "pull-request.json");
      await writeFile(
        input,
        JSON.stringify({
          ...request,
          draft: true,
          maintainer_can_modify: true,
        }),
        { mode: 0o600 },
      );
      try {
        const data = await ghJSON(
          [
            "api",
            "--hostname",
            repository.host,
            "--method",
            "POST",
            `repos/${repository.nameWithOwner}/pulls`,
            "--input",
            input,
          ],
          obstacle,
        );
        try {
          return parsePullRequest(data);
        } catch {
          throw new GitHubError(
            `${obstacle} GitHub returned an unexpected response.`,
          );
        }
      } finally {
        await rm(input, { force: true });
      }
    },
    async closingIssues(repository, number) {
      const [owner, name] = repository.nameWithOwner.split("/");
      const obstacle = "Cannot read the issues the draft will close.";
      const response = await ghJSON(
        [
          "api",
          "--hostname",
          repository.host,
          "graphql",
          "-f",
          `query=${CLOSING_QUERY}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${number}`,
        ],
        obstacle,
      );
      try {
        if (!response || typeof response !== "object")
          throw new Error("Expected an object");
        if ((response as ObjectValue).errors !== undefined)
          throw new Error("GraphQL errors");
        const nodes = array(
          object(
            object(
              object(object((response as ObjectValue).data).repository)
                .pullRequest,
            ).closingIssuesReferences,
          ).nodes,
        );
        return nodes.map(
          (node) =>
            `${text(object(object(node).repository).nameWithOwner)}#${count(object(node).number)}`,
        );
      } catch {
        throw new GitHubError(
          `${obstacle} GitHub returned an unexpected response.`,
        );
      }
    },
    async ciState(repository, commit) {
      const api = ["api", "--hostname", repository.host];
      const obstacle = "Cannot read the CI state.";
      const pages = (path: string) =>
        ghJSON(
          [
            ...api,
            `repos/${repository.nameWithOwner}/commits/${commit}/${path}?per_page=100`,
            "--paginate",
            "--slurp",
          ],
          obstacle,
        );
      const runs = await pages("check-runs");
      const statuses = await pages("status");
      try {
        return summarizeCi(
          ciEntries(runs, "check_runs").map((entry) => ({
            status: text(object(entry).status),
            conclusion: object(entry).conclusion ?? null,
          })),
          ciEntries(statuses, "statuses").map((entry) =>
            text(object(entry).state),
          ),
        );
      } catch {
        throw new GitHubError(
          `${obstacle} GitHub returned an unexpected response.`,
        );
      }
    },
  };
}

function ciEntries(data: unknown, key: "check_runs" | "statuses") {
  const pages = array(data).map(object);
  const items = pages.flatMap((page) => array(page[key]));
  if (
    !pages.length ||
    pages.some((page) => count(page.total_count) !== items.length)
  )
    throw new Error("Incomplete CI results");
  return items;
}

const FAILING = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

/** One summary of check runs and commit statuses, as GitHub reported them at one moment. */
export function summarizeCi(
  runs: { status: string; conclusion: unknown }[],
  statuses: string[],
): CiState {
  const total = runs.length + statuses.length;
  const pending =
    runs.filter((run) => run.status !== "completed").length +
    statuses.filter((state) => state === "pending").length;
  const failing =
    runs.filter(
      (run) =>
        run.status === "completed" && FAILING.has(String(run.conclusion)),
    ).length +
    statuses.filter((state) => state === "failure" || state === "error").length;
  const state =
    total === 0
      ? "none"
      : failing > 0
        ? "failing"
        : pending > 0
          ? "pending"
          : "passing";
  return { state, total, pending, failing };
}

export function ciText(ci: CiState) {
  switch (ci.state) {
    case "unknown":
      return "unknown (GitHub did not report it)";
    case "none":
      return "no checks reported yet";
    case "pending":
      return `pending (${ci.pending} of ${ci.total} still running)`;
    case "failing":
      return `failing (${ci.failing} of ${ci.total} failed${ci.pending ? `, ${ci.pending} still running` : ""})`;
    case "passing":
      return `passing (${ci.total} of ${ci.total})`;
  }
}
