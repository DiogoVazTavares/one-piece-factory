// The run's one correction. When independent verification rejects the candidate, the factory
// returns its observations to the same Codex session, by its recorded ID, under the same
// restrictions and deadline. The agent edits the workspace and returns a revised handoff. The
// factory commits the edits and verifies the new commit from scratch: only fresh passing
// evidence counts, and an explanation alone cannot overturn a failed check. There is no second
// correction.
import { printableLine } from "./printable.ts";
import {
  HandoffError,
  workspaceChanges,
  type Check,
  type ChangedFile,
  type ChangeHandoff,
  type Handoff,
  type Revision,
} from "./handoff.ts";
import type { ReadyRun } from "./run-store.ts";
import { verificationFeedback, type Verification } from "./verify.ts";

const quote = (command: string) => `\`${printableLine(command)}\``;

/** The message that continues the agent's session with the factory's rejection. */
export function correctionPrompt(
  run: ReadyRun,
  handoff: ChangeHandoff,
  verification: Verification,
  deadline: Date,
  now: Date,
): string {
  const candidate = run.candidate!;
  const seconds = Math.max(
    0,
    Math.floor((deadline.getTime() - now.getTime()) / 1000),
  );
  const amount = seconds < 60 ? seconds : Math.floor(seconds / 60);
  const unit = seconds < 60 ? "second" : "minute";
  const checks = handoff.checks
    .map(
      (check) =>
        `- [${check.kind}] ${quote(check.command)}${check.testMarker ? ` (test marker: ${quote(check.testMarker)})` : ""}`,
    )
    .join("\n");
  return `The factory committed your change as ${candidate.commit} on branch ${candidate.branch} and verified it independently in clean copies. Verification rejected it.

${verificationFeedback(verification)}

## Your one correction

This is the only opportunity to correct the candidate. If the corrected commit fails verification again, or the evidence is inconclusive, the factory stops and keeps the work for the maintainer.

1. Diagnose the cause from the observed output above. Reproduce it in the workspace where you can.
2. Fix the cause in the workspace. The workspace is on the candidate commit, so \`git status\` and \`git diff\` show only edits since then. The factory commits your edits on the same branch and repeats all required verification against the original base and the new commit.
3. If the failure shows that a setup command or the regression test itself was wrong, revise them. Keep every check you proposed before, unchanged; you may add checks but not remove or reword them:
${checks}

The boundaries from the brief still apply: the same sandbox and network limits, and the factory owns Git writes. Do not create branches, stage, commit, push or open pull requests. Finish by ${deadline.toISOString()}, about ${amount} ${unit}${amount === 1 ? "" : "s"} from now.

## Result

Return the final response as JSON matching the same schema as before, describing the corrected change as a whole:

- outcome "change", with branch "${candidate.branch}" and change_type "${handoff.changeType}" unchanged, and a commit_message for the correction commit following the repository's conventions.
- changed_files: every file that differs from the original code, as in your first result, including files from the candidate commit.
- setup, checks and regression: the complete plan for verifying the corrected commit.
- evidence, self_review, risks and pull_request for the whole change. Say in evidence what the failure was and what you changed.
- If you cannot correct it, return outcome "question" with what blocks the correction. The factory then stops and keeps the work. An explanation of why a check failed does not count as a correction.
`;
}

/**
 * Checks the agent's revised handoff against the candidate it corrects and the workspace, and
 * returns the edits to commit. The branch and change type stay the same, and every check from
 * the first handoff stays in the plan. Each edit since the candidate must be explained, either
 * by the revised file list or as a file the candidate changed. A handoff with no edits corrects
 * nothing.
 */
export async function correctionRevision(
  run: ReadyRun,
  original: ChangeHandoff,
  revised: Handoff,
): Promise<{ handoff: ChangeHandoff; revision: Revision }> {
  const candidate = run.candidate!;
  if (revised.outcome !== "change") {
    throw new HandoffError(
      `The agent did not correct the candidate: ${printableLine(revised.question).slice(0, 500)}`,
    );
  }
  if (revised.branch !== candidate.branch)
    throw new HandoffError(
      `The correction proposed branch ${printableLine(revised.branch)} instead of ${candidate.branch}. Nothing was committed.`,
    );
  if (revised.changeType !== original.changeType)
    throw new HandoffError(
      "The correction changed the change type. Nothing was committed.",
    );
  const identity = (check: Check) =>
    JSON.stringify([check.kind, check.command, check.testMarker]);
  const kept = new Set(revised.checks.map(identity));
  const dropped = original.checks.find((check) => !kept.has(identity(check)));
  if (dropped)
    throw new HandoffError(
      `The correction removed or changed the check ${quote(dropped.command)}. Checks can be added, not removed. Nothing was committed.`,
    );
  if (original.regression && !revised.regression)
    throw new HandoffError(
      "The correction removed the regression test. Nothing was committed.",
    );

  const edits = (await workspaceChanges(run.workspace.path))
    .map((change) => change.path)
    .sort();
  if (edits.length === 0) {
    throw new HandoffError(
      "The agent made no edits, so the rejected candidate stands. An explanation alone cannot overturn a failed check.",
    );
  }
  const listed = new Map(revised.files.map((file) => [file.path, file.reason]));
  const unexplained = edits.filter(
    (path) => !listed.has(path) && !candidate.files.includes(path),
  );
  if (unexplained.length > 0) {
    const shown =
      unexplained.slice(0, 5).map(printableLine).join(", ") +
      (unexplained.length > 5 ? ` and ${unexplained.length - 5} more` : "");
    throw new HandoffError(
      `The workspace has changes the agent did not explain: ${shown}. Nothing was committed.`,
    );
  }
  // A candidate file left out of the revised list must be one the correction restores to the original code.
  const files: ChangedFile[] = edits.map((path) => ({
    path,
    reason:
      listed.get(path) ?? "Restored to the original code by the correction.",
  }));
  return {
    handoff: revised,
    revision: {
      commitMessage: revised.commitMessage,
      files,
      expectedCandidateFiles: [...listed.keys()],
    },
  };
}
