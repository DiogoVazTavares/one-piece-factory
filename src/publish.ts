// Publication of a verified candidate as one linked GitHub draft. Immediately before pushing, the
// factory reads the issue again, confirms the exact verified commit and checks whether the default
// branch moved. It pushes only that commit to the candidate branch, opens or finds exactly one
// draft for it, and reports what it confirmed. A response that may have been lost is reconciled
// against GitHub before anything is retried, so a retry cannot create a second branch or draft.
// The factory never merges, never rebases and never waits for CI.
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DraftBodyError, pullRequestBody } from "./draft-body.ts";
import {
  EligibilityError,
  dependencyRepository,
  type EligibleIssue,
  type IssueComment,
  type IssueSnapshot,
} from "./eligibility.ts";
import { factoryGit } from "./factory-git.ts";
import {
  DraftRejected,
  GitHubError,
  githubCLI,
  type GitHub,
  type PullRequest,
  type CiState,
} from "./publication-github.ts";
import { parseHandoff } from "./handoff.ts";
import type { Progress } from "./progress.ts";
import {
  agentDirectory,
  canonical,
  factoryHome,
  loadRun,
  runPaths,
  saveRun,
  WorkspaceError,
  type FailedRun,
  type PublishedRun,
  type ReadyRun,
  type RunRecord,
} from "./run-store.ts";
import {
  checkpoint,
  currentSupervisor,
  RunStopped,
  stepFailure,
} from "./supervisor.ts";
import { currentVerification, verifiedCommit } from "./verify.ts";
import { confirmPushRemote, defaultBranch } from "./workspace.ts";

/** Publication was refused or could not be confirmed. The run record holds the details. */
export class PublicationError extends Error {
  readonly runId: string;
  readonly recordPath: string;
  readonly step: string;
  readonly lastCompletedStep: string;
  readonly workspace: string;

  constructor(
    message: string,
    runId: string,
    recordPath: string,
    step: string,
    lastCompletedStep: string,
    workspace: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.runId = runId;
    this.recordPath = recordPath;
    this.step = step;
    this.lastCompletedStep = lastCompletedStep;
    this.workspace = workspace;
  }
}

/** A failure talking to GitHub or Git while publishing, before it is tied to a step. */
class PublishStepError extends Error {}

type Repository = EligibleIssue["repository"];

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
  linked: true;
  ci: CiState;
  cleanup: Cleanup;
  elapsedMs: number;
};

// Preferences

/**
 * Whether the draft carries the factory footer. Later settings win: the default (on), the global
 * preference, the repository preference, then `--no-attribution` for the run. Preferences live in
 * `config.json` in the factory home, never in the target repository:
 * `{ "attribution": false, "repositories": { "github.com/owner/name": { "attribution": true } } }`.
 */
export async function attributionPreference(
  home: string,
  repository: Repository,
  noAttribution = false,
): Promise<boolean> {
  if (noAttribution) return false;
  const file = join(home, "config.json");
  let config: unknown;
  try {
    config = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return true;
    throw new PublishStepError(
      `Cannot read the factory preferences in ${file}. Fix or remove it.`,
    );
  }
  const invalid = () =>
    new PublishStepError(
      `The factory preferences in ${file} are invalid: "attribution" must be true or false, and "repositories" an object keyed by host/owner/name.`,
    );
  const setting = (value: unknown) => {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw invalid();
    return value;
  };
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw invalid();
  const { attribution, repositories } = config as Record<string, unknown>;
  let preference = setting(attribution) ?? true;
  if (repositories !== undefined) {
    if (
      !repositories ||
      typeof repositories !== "object" ||
      Array.isArray(repositories)
    )
      throw invalid();
    const key = `${repository.host}/${repository.nameWithOwner}`.toLowerCase();
    for (const [name, entry] of Object.entries(repositories)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw invalid();
      const value = setting((entry as Record<string, unknown>).attribution);
      if (name.toLowerCase() === key && value !== undefined) preference = value;
    }
  }
  return preference;
}

// Publication

const commentKey = (comment: IssueComment) =>
  JSON.stringify([comment.author, comment.createdAt, comment.body]);

/** What changed in the issue since the agent was given it. Empty when nothing material did. */
export function requirementChanges(
  before: IssueSnapshot,
  after: IssueSnapshot,
  seen: IssueComment[],
  current: IssueComment[],
): string[] {
  const changes: string[] = [];
  if (before.title !== after.title) changes.push("its title changed");
  if ((before.body ?? "") !== (after.body ?? ""))
    changes.push("its description changed");
  const requirements = (snapshot: IssueSnapshot) =>
    snapshot.dependencies
      .map(({ url, title, body }) => JSON.stringify([url, title, body]))
      .sort()
      .join("\n");
  if (requirements(before) !== requirements(after))
    changes.push("its dependencies changed");
  const known = new Set(seen.map(commentKey));
  const added = current.filter(
    (comment) => !known.has(commentKey(comment)),
  ).length;
  const removed =
    seen.length -
    current.filter((comment) => known.has(commentKey(comment))).length;
  if (added)
    changes.push(
      `${added} ${added === 1 ? "comment was" : "comments were"} added or edited`,
    );
  if (removed > 0 && !added)
    changes.push(
      `${removed} ${removed === 1 ? "comment was" : "comments were"} removed`,
    );
  return changes;
}

function isDiscussion(value: unknown): value is IssueComment[] {
  return (
    Array.isArray(value) &&
    value.every(
      (comment) =>
        comment &&
        typeof comment.body === "string" &&
        (comment.author === null || typeof comment.author === "string") &&
        (comment.createdAt === null || typeof comment.createdAt === "string"),
    )
  );
}

async function readSeenComments(file: string) {
  try {
    const { comments, discussions } = JSON.parse(await readFile(file, "utf8"));
    if (
      !isDiscussion(comments) ||
      !discussions ||
      typeof discussions !== "object" ||
      Array.isArray(discussions) ||
      !Object.values(discussions).every(isDiscussion)
    )
      throw new Error("Invalid discussions");
    return {
      comments,
      discussions: discussions as Record<string, IssueComment[]>,
    };
  } catch {
    throw new PublishStepError(
      "Cannot read the issue comments the agent was given, so changes to the requirements cannot be ruled out.",
    );
  }
}

async function confirmLink(
  github: GitHub,
  repository: Repository,
  number: number,
  issue: number,
  delay: number,
) {
  const target = `${repository.nameWithOwner}#${issue}`.toLowerCase();
  let unavailable = false;
  for (let look = 0; look < 3; look++) {
    if (look) await sleep(delay);
    checkpoint();
    try {
      const issues = await github.closingIssues(repository, number);
      if (issues.some((entry) => entry.toLowerCase() === target)) return;
      unavailable = false;
    } catch (error) {
      if (error instanceof RunStopped) throw error;
      unavailable = true;
    }
  }
  throw new PublishStepError(
    unavailable
      ? `Cannot confirm the link to issue #${issue} with GitHub.`
      : `GitHub does not list issue #${issue} among the issues this draft closes.`,
  );
}

function git(
  cwd: string,
  args: string[],
  obstacle: string,
  timeoutMs = 60_000,
  stdin?: Uint8Array,
) {
  return factoryGit(
    args,
    obstacle,
    timeoutMs,
    {
      cwd,
      env: { LC_ALL: "C" },
      fail: (message) => new PublishStepError(message),
      classify: () => undefined,
    },
    stdin,
  );
}

async function remoteBranch(
  run: ReadyRun,
  branch: string,
): Promise<string | null> {
  const { remote } = run.base;
  const output = await git(
    run.checkout,
    ["ls-remote", "--heads", remote, `refs/heads/${branch}`],
    `Cannot read branch ${branch} on remote ${remote}.`,
  );
  const line = output
    .split("\n")
    .find((entry) => entry.split("\t")[1] === `refs/heads/${branch}`);
  return line?.split("\t")[0] ?? null;
}

/**
 * Runs a remote action at most twice. After any failure, `reconcile` asks the remote whether the
 * action took effect anyway, looking several times because listings can lag. Only if it plainly
 * did not is the action tried again.
 */
async function reconciled<T>(
  description: string,
  action: () => Promise<T>,
  reconcile: () => Promise<T | null>,
  delayMs: number,
  canRetry: (error: unknown) => boolean,
): Promise<{ value: T; reconciled: boolean }> {
  const supervisor = currentSupervisor();
  const attempt = () =>
    supervisor ? supervisor.remoteEffect(description, action) : action();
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
      if (look > 0) await sleep(delayMs);
      checkpoint();
      const existing = await reconcile();
      if (existing !== null) return { value: existing, reconciled: true };
    }
    if (!canRetry(failure)) break;
  }
  throw failure;
}

/** A few names, then a count, so a large build tree keeps the cleanup line short. */
function names(paths: string[]) {
  return paths.length <= 5
    ? paths.join(", ")
    : `${paths.slice(0, 5).join(", ")} and ${paths.length - 5} more`;
}

/** Return a reason to keep the workspace unless every match comes from a published rule. */
async function checkIgnoredOutput(
  workspace: string,
  commit: string,
  paths: string[],
): Promise<string | null> {
  const unknown = "cannot verify the workspace's ignore rules";
  // A lossy UTF-8 conversion could identify a different file.
  if (paths.some((path) => path.includes("\ufffd"))) return unknown;
  const input = new TextEncoder().encode(paths.join("\0") + "\0");
  const matches = await git(
    workspace,
    ["check-ignore", "--verbose", "--stdin", "-z"],
    unknown,
    60_000,
    input,
  );
  // Git emits source, line number, pattern and input path, each terminated by NUL.
  const fields = matches.split("\0");
  if (fields.pop() !== "" || fields.length !== paths.length * 4) return unknown;
  const sources = new Set<string>();
  const local: string[] = [];
  for (const [i, path] of paths.entries()) {
    const source = fields[i * 4];
    if (!source || fields[i * 4 + 3] !== path) return unknown;
    if (
      source === ".gitignore" ||
      (basename(source) === ".gitignore" &&
        path.startsWith(dirname(source) + "/"))
    ) {
      sources.add(source);
    } else local.push(path);
  }
  if (local.length)
    return `${names(local)} ${local.length === 1 ? "is" : "are"} ignored only by local exclude rules and ${local.length === 1 ? "was" : "were"} never published`;

  // Status can hide local edits (e.g. skip-worktree). Compare the actual bytes once per source.
  for (const source of sources) {
    const published = await git(
      workspace,
      ["rev-parse", "--verify", `${commit}:${source}`],
      unknown,
    );
    const current = await git(
      workspace,
      ["hash-object", "--no-filters", "--", source],
      unknown,
    );
    if (current.trim() !== published.trim())
      return `${source} differs from the published commit`;
  }
  return null;
}

/**
 * Removes the workspace once everything in it is published. Output ignored by a .gitignore in
 * the published commit, such as `__pycache__` from running tests, is the project's build output
 * and is discarded. Anything ignored only by local rules (`.git/info/exclude`, global excludes)
 * may be private, so its presence keeps the workspace, as do changes and untracked files.
 */
async function removeWorkspace(
  run: ReadyRun,
  commit: string,
): Promise<Cleanup> {
  const workspace = run.workspace.path;
  let discarded: string[] = [];
  try {
    const status = await git(
      workspace,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
      ],
      "Cannot read the workspace status.",
    );
    const entries = status.split("\0").filter(Boolean);
    if (entries.some((entry) => !entry.startsWith("!! ")))
      return {
        removed: false,
        detail: `retained ${workspace}: it has changes that were not published`,
      };
    const ignored = entries.map((entry) => entry.slice(3));
    if (ignored.length) {
      const reason = await checkIgnoredOutput(workspace, commit, ignored);
      if (reason)
        return { removed: false, detail: `retained ${workspace}: ${reason}` };
      discarded = ignored;
    }
    const head = (
      await git(
        workspace,
        ["rev-parse", "--verify", "HEAD"],
        "Cannot read the workspace HEAD.",
      )
    ).trim();
    if (head !== commit)
      return {
        removed: false,
        detail: `retained ${workspace}: its HEAD is not the published commit`,
      };
    await git(
      run.checkout,
      ["worktree", "remove", "--", workspace],
      "Cannot remove the workspace.",
      120_000,
    );
  } catch (error) {
    if (error instanceof RunStopped) throw error;
    return {
      removed: false,
      detail: `retained ${workspace}: ${error instanceof Error ? error.message : "removal failed"}`,
    };
  }
  return {
    removed: true,
    detail: `removed ${workspace}${discarded.length ? `, discarding ignored build output: ${names(discarded)}` : ""}`,
  };
}

/**
 * Publishes the run's verified commit as one draft pull request linked to its issue. Stops before
 * pushing if the issue closed, gained a blocker, changed its requirements or already has other
 * active work, if the candidate is no longer the verified commit or if it conflicts with a newer
 * default branch. Removes the workspace only when it is clean and fully published.
 */
export async function publishCandidate(
  runId: string,
  options: PublishOptions = {},
): Promise<PublicationResult> {
  const now = options.now ?? (() => new Date());
  const progress = options.progress;
  const github = options.github ?? githubCLI();
  const home = await canonical(options.home ?? factoryHome());
  const paths = runPaths(home, runId);
  const loaded = await loadRun(runId, { home });
  let step = "confirming the verified commit";
  const advance = (next: string) => {
    step = next;
    checkpoint();
  };
  let lastCompletedStep = loaded.lastCompletedStep;
  let pushed: string | null = null;
  let opened: PullRequest | null = null;
  let uncertainDraft: string | null = null;
  const fail = (message: string) => new PublishStepError(message);
  const delayMs = options.reconcileDelayMs ?? 2_000;
  const latestRef = `refs/one-piece/runs/${runId}/latest`;
  try {
    checkpoint();
    progress?.step(
      "Rechecking the issue, the verified commit and the default branch before publishing",
    );
    const commit = await verifiedCommit(runId, { home });
    const run = await loadRun(runId, { home });
    if (run.state !== "ready" || !run.candidate)
      throw fail(`Run ${runId} is not ready to publish.`);
    const verification = await currentVerification(run, { home });
    if (
      verification?.outcome !== "verified" ||
      verification.candidate !== commit
    )
      throw fail(
        `Run ${runId} has no current verification for commit ${commit}.`,
      );
    const { branch } = run.candidate;
    const { repository } = run;
    const issueNumber = run.issue.number;
    const attribution = await attributionPreference(
      home,
      repository,
      options.noAttribution,
    );

    advance("rechecking the issue");
    const before = JSON.parse(
      await readFile(paths.snapshot, "utf8"),
    ) as IssueSnapshot;
    const seen = await readSeenComments(paths.comments);
    const fresh = await github
      .recheckIssue(repository, issueNumber)
      .catch((error: unknown) => {
        if (error instanceof EligibilityError)
          throw fail(`The issue is no longer eligible: ${error.message}`);
        throw error;
      });
    const changes = requirementChanges(
      before,
      fresh.snapshot,
      seen.comments,
      await github.readComments(repository, issueNumber),
    );
    if (!changes.length) {
      for (const dependency of fresh.snapshot.dependencies) {
        const owner = dependencyRepository(repository.host, dependency);
        const comments = await github.readComments(owner, dependency.number);
        const previous = seen.discussions[dependency.url];
        if (
          !previous ||
          previous.length !== comments.length ||
          previous.some(
            (entry, i) => commentKey(entry) !== commentKey(comments[i]!),
          )
        ) {
          changes.push(`the discussion on ${dependency.url} changed`);
        }
      }
    }
    if (changes.length) {
      throw fail(
        `The issue changed after the agent started: ${changes.join("; ")}. The verified work may no longer match the requirements. Review the issue, then restart.`,
      );
    }

    advance("checking the default branch");
    const { remote, branch: baseBranch } = run.base;
    await confirmPushRemote(run.checkout, remote, repository);
    if ((await defaultBranch(run.checkout, remote)) !== baseBranch)
      throw fail(
        `The default branch of remote ${remote} is no longer ${baseBranch}.`,
      );
    await git(
      run.checkout,
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--refmap=",
        remote,
        `+refs/heads/${baseBranch}:${latestRef}`,
      ],
      `Cannot fetch ${baseBranch} from remote ${remote}.`,
      120_000,
    );
    const currentBase = (
      await git(
        run.checkout,
        ["rev-parse", "--verify", `${latestRef}^{commit}`],
        "Cannot resolve the current default branch.",
      )
    ).trim();
    if (currentBase !== run.base.commit) {
      progress?.step(
        `${baseBranch} advanced since verification: checking that the candidate still merges`,
      );
      // merge-tree writes only objects. It fails on any conflict, or if a merge driver would be needed.
      await git(
        run.workspace.path,
        ["merge-tree", "--write-tree", "--no-messages", currentBase, commit],
        "",
        120_000,
      ).catch(() => {
        throw fail(
          `${baseBranch} advanced from ${run.base.commit} to ${currentBase}, and the verified commit ${commit} does not merge onto it without conflicts. Nothing was rebased or pushed.`,
        );
      });
    }
    lastCompletedStep = "rechecked eligibility before publishing";

    advance("checking existing pull requests");
    const existing = await github.pullRequestsForBranch(repository, branch);
    const ours = existing.filter(
      (pr) =>
        pr.headRepository?.toLowerCase() ===
          repository.nameWithOwner.toLowerCase() && pr.headRef === branch,
    );
    const finished = ours.find((pr) => pr.state !== "open");
    if (finished)
      throw fail(
        `Pull request ${finished.url} for branch ${branch} is already ${finished.state}. Nothing was pushed.`,
      );
    const moved = ours.find((pr) => pr.headSha !== commit);
    if (moved)
      throw fail(
        `Pull request ${moved.url} for branch ${branch} points at ${moved.headSha}, not the verified commit ${commit}. Nothing was pushed.`,
      );
    const others = fresh.activePullRequests.filter(
      (url) => !ours.some((pr) => pr.url === url),
    );
    if (others.length)
      throw fail(
        `Another active pull request now references the issue: ${others.join(", ")}. Review it before publishing. Nothing was pushed.`,
      );
    const atRemote = await remoteBranch(run, branch);
    if (atRemote !== null && atRemote !== commit)
      throw fail(
        `Branch ${branch} already exists on remote ${remote} at ${atRemote}, not the verified commit. Nothing was overwritten.`,
      );

    const handoff = await readFile(
      join(agentDirectory(home, runId, !!run.correction), "result.json"),
      "utf8",
    ).then(
      (data) => parseHandoff(JSON.parse(data)),
      () => null,
    );
    if (handoff?.outcome !== "change")
      throw fail("Cannot read the agent's suggested pull request content.");
    const { title, body: agentBody } = handoff.pullRequest;
    const body = pullRequestBody({
      runId,
      repository,
      issue: issueNumber,
      agentBody,
      verification,
      baseBranch,
      currentBase,
      attribution,
    });

    advance("pushing the verified branch");
    progress?.step(`Pushing the verified commit to ${branch}`);
    let pushReconciled = atRemote === commit;
    if (!pushReconciled) {
      // An empty lease requires the remote branch to be absent: nothing can be overwritten. Git also
      // records the pushed branch as the checkout's remote-tracking ref, as any push would.
      const push = await reconciled(
        `push of ${branch} to remote ${remote}`,
        () =>
          git(
            run.checkout,
            [
              "push",
              "--porcelain",
              "--no-follow-tags",
              "--recurse-submodules=no",
              `--force-with-lease=refs/heads/${branch}:`,
              "--",
              remote,
              `${commit}:refs/heads/${branch}`,
            ],
            `Cannot push ${branch} to remote ${remote}.`,
            180_000,
          ),
        async () => {
          const now = await remoteBranch(run, branch);
          if (now !== null && now !== commit)
            throw fail(
              `Branch ${branch} appeared on remote ${remote} at ${now}, not the verified commit. Nothing was overwritten.`,
            );
          return now === commit ? "" : null;
        },
        delayMs,
        () => true,
      );
      pushReconciled = push.reconciled;
    }
    if ((await remoteBranch(run, branch)) !== commit)
      throw fail(
        `Could not confirm that branch ${branch} on remote ${remote} points at the verified commit.`,
      );
    pushed = branch;
    lastCompletedStep = "pushed the verified branch";
    await saveRun<ReadyRun>(home, { ...run, lastCompletedStep }, now);

    advance("opening the draft pull request");
    const findOurs = async () => {
      const open = (
        await github.pullRequestsForBranch(repository, branch)
      ).filter(
        (pr) =>
          pr.headRepository?.toLowerCase() ===
            repository.nameWithOwner.toLowerCase() &&
          pr.headRef === branch &&
          pr.state === "open",
      );
      if (open.length > 1)
        throw fail(
          `Several open pull requests use branch ${branch}: ${open.map((pr) => pr.url).join(", ")}.`,
        );
      return open[0] ?? null;
    };
    let pullRequest = ours.find((pr) => pr.state === "open") ?? null;
    let prReconciled = pullRequest !== null;
    if (!pullRequest) {
      progress?.step("Opening the draft pull request");
      const description = `draft pull request for ${branch}`;
      const created = await reconciled(
        description,
        async () => {
          uncertainDraft = description;
          try {
            return await github.createDraft(
              repository,
              { title, body, head: branch, base: baseBranch },
              paths.directory,
            );
          } catch (error) {
            if (error instanceof DraftRejected) uncertainDraft = null;
            throw error;
          }
        },
        findOurs,
        delayMs,
        (error) => error instanceof DraftRejected,
      );
      uncertainDraft = null;
      pullRequest = created.value;
      prReconciled = created.reconciled;
    }
    opened = pullRequest;
    lastCompletedStep = prReconciled
      ? "found the existing draft pull request"
      : "opened the draft pull request";

    advance("confirming the draft pull request");
    // Reading the draft by number is current even when the branch listing still lags.
    const confirmed = await github.pullRequest(repository, pullRequest.number);
    const duplicates = (
      await github.pullRequestsForBranch(repository, branch)
    ).filter(
      (pr) =>
        pr.state === "open" &&
        pr.headRef === branch &&
        pr.number !== confirmed.number,
    );
    if (
      confirmed.state !== "open" ||
      confirmed.headRef !== branch ||
      confirmed.headRepository?.toLowerCase() !==
        repository.nameWithOwner.toLowerCase()
    ) {
      throw fail(
        `Pull request ${confirmed.url} is not an open pull request from branch ${branch}.`,
      );
    }
    if (duplicates.length)
      throw fail(
        `More than one open pull request uses branch ${branch}: ${[confirmed, ...duplicates].map((pr) => pr.url).join(", ")}.`,
      );
    if (!confirmed.draft)
      throw fail(
        `Pull request ${confirmed.url} is not a draft. The factory does not change it.`,
      );
    if (confirmed.headSha !== commit)
      throw fail(
        `Pull request ${confirmed.url} points at ${confirmed.headSha}, not the verified commit ${commit}.`,
      );
    if (confirmed.baseRef !== baseBranch)
      throw fail(
        `Pull request ${confirmed.url} targets ${confirmed.baseRef}, not ${baseBranch}.`,
      );
    await confirmLink(
      github,
      repository,
      confirmed.number,
      issueNumber,
      delayMs,
    );
    const publication = {
      branch,
      commit,
      pullRequest: { number: confirmed.number, url: confirmed.url },
      testedBase: run.base.commit,
      currentBase,
      attribution,
      publishedAt: now().toISOString(),
      workspaceRemoved: false,
    };
    lastCompletedStep = "confirmed the draft pull request";
    let published = await saveRun<PublishedRun>(
      home,
      { ...run, state: "published", lastCompletedStep, publication },
      now,
    );

    // Reporting and tidying after confirmation never undoes the publication.
    advance("reading the CI state");
    const ci = await github
      .ciState(repository, commit)
      .catch((error: unknown): CiState => {
        if (error instanceof RunStopped) throw error;
        return { state: "unknown", total: 0, pending: 0, failing: 0 };
      });
    advance("cleaning up the workspace");
    const cleanup = await removeWorkspace(run, commit);
    await git(run.checkout, ["update-ref", "-d", latestRef], "").catch(
      () => undefined,
    );
    if (cleanup.removed) {
      await git(run.checkout, ["update-ref", "-d", run.base.ref], "").catch(
        () => undefined,
      );
      published = await saveRun<PublishedRun>(
        home,
        {
          ...published,
          publication: { ...publication, workspaceRemoved: true },
          lastCompletedStep: "removed the published workspace",
        },
        now,
      );
    }
    progress?.step(`Draft pull request ready: ${confirmed.url}`);
    return {
      run: published,
      record: paths.record,
      pullRequest: publication.pullRequest,
      reconciled: { push: pushReconciled, pullRequest: prReconciled },
      testedBase: run.base.commit,
      currentBase,
      linked: true,
      ci,
      cleanup,
      elapsedMs: now().getTime() - Date.parse(run.createdAt),
    };
  } catch (error) {
    const known =
      error instanceof PublishStepError ||
      error instanceof GitHubError ||
      error instanceof DraftBodyError ||
      error instanceof WorkspaceError ||
      error instanceof EligibilityError ||
      error instanceof RunStopped;
    let reason = known ? error.message : "Publication stopped unexpectedly.";
    if (opened) reason += ` Observed pull request: ${opened.url}.`;
    else if (pushed)
      reason += ` Branch ${pushed} was pushed at the verified commit; no draft pull request was confirmed.`;
    if (uncertainDraft)
      reason += " Draft creation is uncertain. Check GitHub before retrying.";
    const failure = stepFailure(step, error, reason);
    if (uncertainDraft) failure.uncertainRemoteEffects = [uncertainDraft];
    await git(loaded.checkout, ["update-ref", "-d", latestRef], "").catch(
      () => undefined,
    );
    const latest: RunRecord | null = await loadRun(runId, { home }).catch(
      () => null,
    );
    if (latest?.state === "ready") {
      await saveRun<FailedRun>(
        home,
        { ...latest, state: "failed", failure, lastCompletedStep },
        now,
      ).catch(() => undefined);
    }
    throw new PublicationError(
      failure.reason,
      runId,
      paths.record,
      step,
      lastCompletedStep,
      loaded.workspace.path,
      { cause: error },
    );
  }
}
