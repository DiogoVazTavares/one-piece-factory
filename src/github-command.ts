import { runCommand } from "./command.ts";

export class EligibilityError extends Error {}

export function githubFailure(stderr: string) {
  if (/rate limit|rate_limit|secondary rate/i.test(stderr))
    return "GitHub rate limit reached. Retry after the limit resets.";
  if (
    /HTTP 401\b|Bad credentials|authentication required|gh auth login/i.test(
      stderr,
    )
  )
    return "GitHub authentication failed. Run gh auth status.";
  if (/HTTP 404\b/.test(stderr))
    return "Resource unavailable: it does not exist or your account cannot access it.";
  if (/HTTP 403\b/.test(stderr))
    return "GitHub denied access. Check repository permissions with gh auth status.";
}

export function readCommand(
  command: string[],
  obstacle: string,
  timeoutMs = 30_000,
) {
  return runCommand(command, obstacle, timeoutMs, {
    fail: (message) => new EligibilityError(message),
    classify: githubFailure,
  });
}
