// GitHub reads are deliberately separate from the runner: this module cannot
// create a worktree, launch Codex or change an issue.
import { readCommand, EligibilityError } from "./github-command.ts";
export { EligibilityError } from "./github-command.ts";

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
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Expected an integer");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Expected text");
  return value;
}
function parseIssue(value: unknown) {
  const data = object(value);
  if (data.pull_request || !["open", "closed"].includes(text(data.state)))
    throw new Error("Expected an issue");
  const number = integer(data.number);
  if (number === 0) throw new Error("Expected an issue number");
  return {
    number,
    state: data.state as "open" | "closed",
    url: text(data.html_url),
    title: text(data.title),
    data,
  };
}

async function json(command: string[], obstacle: string): Promise<unknown> {
  const output = await readCommand(command, obstacle);
  try {
    return JSON.parse(output);
  } catch {
    throw new EligibilityError(`${obstacle} GitHub returned invalid JSON.`);
  }
}

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String) {
  repository(owner:$owner,name:$name) {
    issue(number:$number) {
      closedByPullRequestsReferences(first:100,after:$endCursor,includeClosedPrs:true) {
        nodes { number url state }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const REFERENCE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String) {
  repository(owner:$owner,name:$name) {
    issue(number:$number) {
      timelineItems(first:100,after:$endCursor,itemTypes:[CROSS_REFERENCED_EVENT]) {
        nodes {
          __typename
          ... on CrossReferencedEvent {
            source { __typename ... on PullRequest { number url state } }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

async function resolveRepository() {
  await readCommand(
    ["git", "rev-parse", "--show-toplevel"],
    "Run one-piece from a Git checkout (not a bare repository).",
  );
  const repositoryObstacle =
    "Cannot resolve the checkout's GitHub repository. Check its remote and run gh auth status.";
  let repository: string;
  let url: string;
  let host: string;
  try {
    const data = object(
      await json(
        ["gh", "repo", "view", "--json", "nameWithOwner,url"],
        repositoryObstacle,
      ),
    );
    repository = text(data.nameWithOwner);
    url = text(data.url);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
      throw new Error("Invalid repository");
    const parsedURL = new URL(url);
    host = parsedURL.hostname;
    if (parsedURL.protocol !== "https:") throw new Error("Invalid URL");
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(repositoryObstacle);
  }
  return { repository, url, host };
}
type Repository = Awaited<ReturnType<typeof resolveRepository>>;

async function readSubmittedIssue(
  api: string[],
  endpoint: string,
  issueURL: string,
  number: number,
) {
  let submitted: ReturnType<typeof parseIssue>;
  let dependencyCount: number;
  const issueObstacle = `Cannot read issue ${issueURL}. Confirm it exists, is an issue and you have repository access (gh auth status).`;
  try {
    const data = object(await json([...api, endpoint], issueObstacle));
    if (data.pull_request)
      throw new EligibilityError(
        `#${number} is a pull request. Submit an issue number: ${issueURL}.`,
      );
    submitted = parseIssue(data);
    if (submitted.number !== number) throw new Error("Wrong issue");
    if (submitted.state === "closed")
      throw new EligibilityError(
        `Issue is closed: ${submitted.url}. Submit an open issue.`,
      );
    try {
      dependencyCount = integer(
        object(submitted.data.issue_dependencies_summary).total_blocked_by,
      );
    } catch {
      throw new EligibilityError(
        `Cannot verify dependencies for ${issueURL}: GitHub omitted or returned an invalid dependency summary. Check GitHub server support and retry.`,
      );
    }
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(issueObstacle);
  }
  return { submitted, dependencyCount };
}

async function readDependencies(
  api: string[],
  endpoint: string,
  issueURL: string,
  dependencyCount: number,
) {
  const dependencyObstacle = `Cannot read all dependencies for ${issueURL}. Check access to its blocked-by issues and retry.`;
  let dependencies: ReturnType<typeof parseIssue>[];
  try {
    const pages = array(
      await json(
        [
          ...api,
          `${endpoint}/dependencies/blocked_by?per_page=100`,
          "--paginate",
          "--slurp",
        ],
        dependencyObstacle,
      ),
    );
    dependencies = pages.flatMap((page) => array(page).map(parseIssue));
    if (
      dependencies.length !== dependencyCount ||
      new Set(dependencies.map((item) => item.url)).size !== dependencyCount
    )
      throw new Error("Incomplete dependencies");
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(dependencyObstacle);
  }
  const blockers = dependencies.filter((item) => item.state === "open");
  if (blockers.length)
    throw new EligibilityError(
      `Issue ${issueURL} is blocked by ${blockers.map((item) => `#${item.number} (${item.url})`).join(", ")}. Resolve the blockers before resubmitting this issue.`,
    );

  return dependencies;
}

/** Open pull requests that reference the issue, by URL. */
async function activePullRequests(
  api: string[],
  repository: Repository,
  number: number,
  issueURL: string,
): Promise<string[]> {
  const prObstacle = `Cannot read associated pull requests for ${issueURL}. Check repository access and retry.`;
  const active = new Set<string>();
  for (const connectionName of [
    "closedByPullRequestsReferences",
    "timelineItems",
  ] as const) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      try {
        const [owner, name] = repository.repository.split("/");
        const args = [
          ...api,
          "graphql",
          "-f",
          `query=${connectionName === "timelineItems" ? REFERENCE_QUERY : PR_QUERY}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${number}`,
        ];
        if (cursor) args.push("-f", `endCursor=${cursor}`);
        const response = object(await json(args, prObstacle));
        if (response.errors !== undefined) throw new Error("GraphQL errors");
        const connection = object(
          object(object(object(response.data).repository).issue)[
            connectionName
          ],
        );
        for (const entry of array(connection.nodes)) {
          let pr = object(entry);
          if (connectionName === "timelineItems") {
            if (pr.__typename !== "CrossReferencedEvent")
              throw new Error("Unexpected timeline event");
            pr = object(pr.source);
            if (pr.__typename === "Issue") continue;
            if (pr.__typename !== "PullRequest")
              throw new Error("Unknown reference source");
          }
          if (integer(pr.number) === 0) throw new Error("Invalid PR number");
          const link = text(pr.url);
          if (!["OPEN", "CLOSED", "MERGED"].includes(text(pr.state)))
            throw new Error("Unknown PR state");
          if (pr.state === "OPEN") active.add(link);
        }
        const page = object(connection.pageInfo);
        if (typeof page.hasNextPage !== "boolean")
          throw new Error("Invalid pagination");
        cursor = page.hasNextPage ? text(page.endCursor) : undefined;
        if (cursor && seen.has(cursor)) throw new Error("Repeated cursor");
        if (cursor) seen.add(cursor);
      } catch (error) {
        if (error instanceof EligibilityError) throw error;
        throw new EligibilityError(prObstacle);
      }
    } while (cursor);
  }
  return [...active].sort();
}

async function findActivePullRequests(
  api: string[],
  repository: Repository,
  number: number,
  issueURL: string,
) {
  const active = await activePullRequests(api, repository, number, issueURL);
  if (active.length)
    throw new EligibilityError(
      `Active pull request already exists for ${issueURL}: ${active.join(", ")}. Review the existing work before resubmitting.`,
    );
}

export type IssueDependency = {
  number: number;
  state: "open" | "closed";
  url: string;
  title: string;
  body: string | null;
};

/** What the factory read about the issue when it accepted the submission. */
export type IssueSnapshot = {
  number: number;
  title: string;
  body: string | null;
  state: "open";
  url: string;
  labels: string[];
  author: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  dependencies: IssueDependency[];
  readAt: string;
};

export type EligibleIssue = {
  repository: { host: string; nameWithOwner: string; url: string };
  number: number;
  url: string;
  title: string;
  snapshot: IssueSnapshot;
};

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function snapshotIssue(
  submitted: ReturnType<typeof parseIssue>,
  dependencies: ReturnType<typeof parseIssue>[],
): IssueSnapshot {
  // Descriptive fields are best effort: an unusual label or author shape must not block eligibility.
  const { data } = submitted;
  const labels = Array.isArray(data.labels)
    ? data.labels.flatMap((label) =>
        typeof label === "string"
          ? [label]
          : (optionalText((label as ObjectValue | null)?.name) ?? []),
      )
    : [];
  return {
    number: submitted.number,
    title: submitted.title,
    body: optionalText(data.body),
    state: "open",
    url: submitted.url,
    labels,
    author: optionalText((data.user as ObjectValue | null | undefined)?.login),
    createdAt: optionalText(data.created_at),
    updatedAt: optionalText(data.updated_at),
    dependencies: dependencies.map(({ number, state, url, title, data }) => ({
      number,
      state,
      url,
      title,
      body: optionalText(data.body),
    })),
    readAt: new Date().toISOString(),
  };
}

export async function checkEligibility(number: number): Promise<EligibleIssue> {
  const repository = await resolveRepository();
  const api = ["gh", "api", "--hostname", repository.host];
  const endpoint = `repos/${repository.repository}/issues/${number}`;
  const issueURL = `${repository.url}/issues/${number}`;
  const { submitted, dependencyCount } = await readSubmittedIssue(
    api,
    endpoint,
    issueURL,
    number,
  );
  const dependencies = await readDependencies(
    api,
    endpoint,
    issueURL,
    dependencyCount,
  );
  await findActivePullRequests(api, repository, number, issueURL);
  return {
    repository: {
      host: repository.host,
      nameWithOwner: repository.repository,
      url: repository.url,
    },
    number,
    url: submitted.url,
    title: submitted.title,
    snapshot: snapshotIssue(submitted, dependencies),
  };
}

/**
 * Reads the issue again for a repository the factory already resolved, as publication does
 * immediately before pushing. Throws EligibilityError if it closed, gained an open blocker or
 * cannot be read. Open pull requests are returned rather than rejected: one may be the run's own.
 */
export async function recheckIssue(
  repository: EligibleIssue["repository"],
  number: number,
): Promise<{ snapshot: IssueSnapshot; activePullRequests: string[] }> {
  const api = ["gh", "api", "--hostname", repository.host];
  const endpoint = `repos/${repository.nameWithOwner}/issues/${number}`;
  const issueURL = `${repository.url}/issues/${number}`;
  const { submitted, dependencyCount } = await readSubmittedIssue(
    api,
    endpoint,
    issueURL,
    number,
  );
  const dependencies = await readDependencies(
    api,
    endpoint,
    issueURL,
    dependencyCount,
  );
  const resolved = {
    repository: repository.nameWithOwner,
    url: repository.url,
    host: repository.host,
  };
  return {
    snapshot: snapshotIssue(submitted, dependencies),
    activePullRequests: await activePullRequests(
      api,
      resolved,
      number,
      issueURL,
    ),
  };
}

export type IssueComment = {
  author: string | null;
  createdAt: string | null;
  body: string;
};

/**
 * Reads every comment on an issue for the agent's brief. Maintainers record decisions
 * there, so an incomplete or unreadable response stops the run rather than omitting them.
 */
export async function readIssueComments(
  repository: EligibleIssue["repository"],
  number: number,
): Promise<IssueComment[]> {
  const issueURL = `${repository.url}/issues/${number}`;
  const obstacle = `Cannot read the comments on ${issueURL}. Check repository access and retry.`;
  try {
    const pages = array(
      await json(
        [
          "gh",
          "api",
          "--hostname",
          repository.host,
          `repos/${repository.nameWithOwner}/issues/${number}/comments?per_page=100`,
          "--paginate",
          "--slurp",
        ],
        obstacle,
      ),
    );
    if (!pages.length) throw new Error("Missing comment page");
    return pages.flatMap((page) =>
      array(page).map((entry) => {
        const data = object(entry);
        if (typeof data.body !== "string")
          throw new Error("Expected a comment body");
        return {
          author: optionalText(
            (data.user as ObjectValue | null | undefined)?.login,
          ),
          createdAt: optionalText(data.created_at),
          body: data.body,
        };
      }),
    );
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(obstacle);
  }
}

/** A dependency can belong to another repository. Never send credentials to a host from the snapshot. */
export function dependencyRepository(
  host: string,
  dependency: IssueDependency,
): EligibleIssue["repository"] {
  const match =
    /^https:\/\/([^/]+)\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(
      dependency.url,
    );
  const nameWithOwner = match?.[2];
  if (
    !nameWithOwner ||
    match?.[1]?.toLowerCase() !== host ||
    !Number.isSafeInteger(dependency.number) ||
    Number(match[3]) !== dependency.number ||
    nameWithOwner.split("/").some((part) => part === "." || part === "..") ||
    dependency.state !== "closed"
  ) {
    throw new EligibilityError(
      "Cannot identify a resolved dependency in the issue snapshot. Check its GitHub URL and state.",
    );
  }
  return { host, nameWithOwner, url: "https://" + host + "/" + nameWithOwner };
}
