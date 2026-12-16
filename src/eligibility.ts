// GitHub reads are deliberately separate from the future runner: this module
// cannot create a worktree, launch Codex or change an issue.
export class EligibilityError extends Error {}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as ObjectValue;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected an array");
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Expected an integer");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Expected text");
  return value;
}
function issue(value: unknown) {
  const data = object(value);
  if (data.pull_request || !["open", "closed"].includes(text(data.state))) throw new Error("Expected an issue");
  const number = integer(data.number);
  if (number === 0) throw new Error("Expected an issue number");
  return { number, state: data.state, url: text(data.html_url), title: text(data.title), data };
}

// Do not forward arbitrary checkout environment to GitHub or print subprocess
// stderr: it can contain credentials, remote URLs or private diagnostics.
async function read(command: string[], obstacle: string): Promise<string> {
  const env: Record<string, string> = { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["PATH", "HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "SYSTEMROOT", "TMPDIR"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  }
  try {
    const child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 });
    const [stdout, , status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (status !== 0) throw new Error("Command failed");
    return stdout;
  } catch {
    throw new EligibilityError(obstacle);
  }
}
async function json(command: string[], obstacle: string): Promise<unknown> {
  const output = await read(command, obstacle);
  try { return JSON.parse(output); }
  catch { throw new EligibilityError(`${obstacle} GitHub returned invalid JSON.`); }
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

export async function checkEligibility(number: number) {
  await read(["git", "rev-parse", "--show-toplevel"], "Run one-piece from a Git checkout (not a bare repository).");
  const repositoryObstacle = "Cannot resolve the checkout's GitHub repository. Check its remote and run gh auth status.";
  let repository: string;
  let url: string;
  try {
    const data = object(await json(["gh", "repo", "view", "--json", "nameWithOwner,url"], repositoryObstacle));
    repository = text(data.nameWithOwner);
    url = text(data.url);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository");
    if (new URL(url).protocol !== "https:") throw new Error("Invalid URL");
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(repositoryObstacle);
  }
  const api = ["gh", "api", "--hostname", new URL(url).hostname];
  const endpoint = `repos/${repository}/issues/${number}`;
  const issueURL = `${url}/issues/${number}`;
  let submitted: ReturnType<typeof issue>;
  let dependencyCount: number;
  const issueObstacle = `Cannot read issue ${issueURL}. Confirm it exists, is an issue and you have repository access (gh auth status).`;
  try {
    submitted = issue(await json([...api, endpoint], issueObstacle));
    if (submitted.number !== number) throw new Error("Wrong issue");
    dependencyCount = integer(object(submitted.data.issue_dependencies_summary).total_blocked_by);
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(issueObstacle);
  }
  if (submitted.state === "closed") throw new EligibilityError(`Issue is closed: ${submitted.url}. Submit an open issue.`);

  const dependencyObstacle = `Cannot read all dependencies for ${issueURL}. Check access to its blocked-by issues and retry.`;
  let dependencies: ReturnType<typeof issue>[];
  try {
    const pages = array(await json([...api, `${endpoint}/dependencies/blocked_by?per_page=100`, "--paginate", "--slurp"], dependencyObstacle));
    dependencies = pages.flatMap(page => array(page).map(issue));
    if (dependencies.length !== dependencyCount || new Set(dependencies.map(item => item.url)).size !== dependencyCount) throw new Error("Incomplete dependencies");
  } catch (error) {
    if (error instanceof EligibilityError) throw error;
    throw new EligibilityError(dependencyObstacle);
  }
  const blockers = dependencies.filter(item => item.state === "open");
  if (blockers.length) throw new EligibilityError(`Issue ${issueURL} is blocked by ${blockers.map(item => `#${item.number} (${item.url})`).join(", ")}. Resolve the blockers before resubmitting this issue.`);

  const prObstacle = `Cannot read associated pull requests for ${issueURL}. Check repository access and retry.`;
  const active: string[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    try {
      const [owner, name] = repository.split("/");
      const args = [...api, "graphql", "-f", `query=${PR_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
      if (cursor) args.push("-f", `endCursor=${cursor}`);
      const response = object(await json(args, prObstacle));
      if (response.errors !== undefined) throw new Error("GraphQL errors");
      const connection = object(object(object(object(response.data).repository).issue).closedByPullRequestsReferences);
      for (const entry of array(connection.nodes)) {
        const pr = object(entry);
        integer(pr.number);
        const link = text(pr.url);
        if (!["OPEN", "CLOSED", "MERGED"].includes(text(pr.state))) throw new Error("Unknown PR state");
        if (pr.state === "OPEN") active.push(link);
      }
      const page = object(connection.pageInfo);
      if (typeof page.hasNextPage !== "boolean") throw new Error("Invalid pagination");
      cursor = page.hasNextPage ? text(page.endCursor) : undefined;
      if (cursor && seen.has(cursor)) throw new Error("Repeated cursor");
      if (cursor) seen.add(cursor);
    } catch (error) {
      if (error instanceof EligibilityError) throw error;
      throw new EligibilityError(prObstacle);
    }
  } while (cursor);
  if (active.length) throw new EligibilityError(`Active pull request already exists for ${issueURL}: ${active.join(", ")}. Review the existing work before resubmitting.`);
  return { repository, number, url: submitted.url, title: submitted.title };
}
