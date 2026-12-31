import type { EligibleIssue } from "./eligibility.ts";
import { printableLine } from "./printable.ts";
import type { Execution, TestRun, Verification } from "./verify.ts";
import { comparisonText } from "./verification-evidence.ts";

type Repository = EligibleIssue["repository"];
export class DraftBodyError extends Error {}

// The pull request body

/** An inline code span that survives any backticks inside it. */
function code(value: string) {
  const line = printableLine(value);
  const longest = Math.max(
    0,
    ...[...line.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = "`".repeat(longest + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

function observed(execution: Execution | null) {
  if (!execution) return "not run";
  if (execution.timedOut) return "timed out";
  return execution.signal
    ? `stopped by signal ${execution.signal}`
    : `exit ${execution.status}`;
}

function testRunText(run: TestRun, expected: string) {
  const result =
    run.result === expected
      ? run.result === "reproduced"
        ? "failed as expected"
        : "passed"
      : run.result.replace(/-/g, " ");
  return `${result} (${observed(run.execution)})`;
}

/** Whether the body already closes the issue with a keyword GitHub recognizes. */
export function closesIssue(
  body: string,
  repository: Repository,
  number: number,
) {
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const targets = [
    `#${number}`,
    `${escape(repository.nameWithOwner)}#${number}`,
    `${escape(repository.url)}/issues/${number}`,
  ].join("|");
  return new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+(?:${targets})(?![\\w/])`,
    "i",
  ).test(body);
}

const BODY_LIMIT = 65_000;

export type BodyInput = {
  runId: string;
  repository: Repository;
  issue: number;
  /** The agent's suggested description, written to the repository's conventions. */
  agentBody: string;
  verification: Pick<
    Verification,
    "base" | "candidate" | "checks" | "regression"
  > & {
    agent: Pick<Verification["agent"], "risks">;
  };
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

  add(
    "## Independent verification",
    "",
    `The factory ran these checks itself, in clean copies of commit ${code(verification.candidate)}, against base ${code(verification.base)} on ${code(input.baseBranch)}. They are separate from the agent's own account above.`,
    "",
  );
  const { regression } = verification;
  if (regression) {
    add(
      `- Regression test ${code(regression.test)} (${code(regression.command)}): ${testRunText(regression.base, "reproduced")} on the original code with only the test changes; ${testRunText(regression.candidate, "passed")} on the candidate.`,
    );
  }
  for (const check of verification.checks) {
    const base = check.comparison
      ? `; on the original code: ${observed(check.baseExecution)}, ${comparisonText[check.comparison]}`
      : "";
    add(
      `- ${check.kind === "acceptance" ? "Acceptance" : "Repository"} check ${code(check.command)}: ${check.result.replace(/-/g, " ")} (${observed(check.execution)})${base}.`,
    );
  }
  if (advanced) {
    add(
      "",
      `> [!NOTE]`,
      `> ${code(input.baseBranch)} advanced to ${code(input.currentBase)} after the base was recorded. The candidate merges onto it without conflicts, but these checks ran against ${code(verification.base)} only. Nothing was rebased.`,
    );
  }

  add(
    "",
    "### Not independently verified",
    "",
    "- Behavior the checks above do not exercise.",
    "- The agent's own evidence and self-review.",
  );
  if (advanced)
    add(`- The candidate combined with the newer ${code(input.baseBranch)}.`);

  add("", "### Risks reported by the agent", "");
  if (verification.agent.risks.length) {
    const risks = verification.agent.risks
      .map((risk) => `- ${printableLine(risk)}`)
      .join("\n");
    add(
      risks.length > 10_000
        ? risks.slice(0, 10_000) +
            "\n\n_(Risks shortened. See the run record.)_"
        : risks,
    );
  } else add("- None reported.");

  add(
    "",
    "### Review status",
    "",
    "Self-reviewed by the agent only. No independent review has taken place. CI results are not part of this verification. This draft awaits maintainer review.",
  );
  if (input.attribution)
    add(
      "",
      "---",
      `<sub>Opened by One Piece Factory · run ${code(input.runId)}</sub>`,
    );
  const factory = lines.join("\n");

  const reference = `\n\nCloses #${issue}`;
  const notice =
    "\n\n_(Description shortened by the factory to fit GitHub's limit.)_";
  const room = BODY_LIMIT - factory.length - reference.length - 3;
  if (room < notice.length)
    throw new DraftBodyError(
      "The verification evidence exceeds the draft description limit. Nothing was pushed.",
    );
  let agent = input.agentBody.trim();
  if (agent.length > room)
    agent = agent.slice(0, room - notice.length) + notice;
  const closing = closesIssue(agent, repository, issue) ? "" : reference;
  return `${agent}${closing}\n\n${factory}\n`;
}
