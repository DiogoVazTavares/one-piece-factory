// Whether the process that owns a run is still working on it. Runs stay in the foreground, so
// a run in progress belongs to a live `one-piece` process. A run whose process has gone is
// stopped, whatever its record says, and its work can only be inspected or restarted.

/** The process that created a run and carries it through to its outcome. */
export type Owner = { pid: number; startedAt: string };

/** The Bun process start, as the kernel's elapsed time would report it. */
export function currentOwner(): Owner {
  return { pid: process.pid, startedAt: new Date(performance.timeOrigin).toISOString() };
}

/** ps reports elapsed time to the second; allow for rounding and a slow start. */
const START_TOLERANCE_MS = 5_000;

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

/** `[[dd-]hh:]mm:ss` as printed by `ps -o etime=`. */
export function parseElapsed(text: string): number | null {
  const match = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!match) return null;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
}

/**
 * True when the owner is running, false when it has certainly stopped and null when this
 * cannot be determined. A process ID reused by an unrelated process counts as stopped:
 * that process started at a different time.
 */
export async function ownerAlive(owner: Owner, now = () => new Date()): Promise<boolean | null> {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    // EPERM: a process exists but belongs to someone else; check its start time below.
    if (!hasCode(error, "EPERM")) return null;
  }
  try {
    const child = Bun.spawn(["ps", "-o", "etime=", "-p", String(owner.pid)], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
    });
    const timer = setTimeout(() => child.kill(), 5_000);
    const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]).finally(() => clearTimeout(timer));
    // ps exits unsuccessfully when the process ended between the two checks.
    if (status !== 0 && output.trim() === "") return false;
    const elapsed = parseElapsed(output);
    if (elapsed === null) return null;
    const started = now().getTime() - elapsed;
    return Math.abs(started - Date.parse(owner.startedAt)) <= START_TOLERANCE_MS;
  } catch {
    return null;
  }
}
