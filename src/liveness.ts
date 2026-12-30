// Whether the process that owns a run is still working on it. Runs stay in the foreground, so
// a run in progress belongs to a live `one-piece` process. A run whose process has gone is
// stopped, whatever its record says, and its work can only be inspected or restarted.

import { execFile } from "node:child_process";

/** The process that created a run and carries it through to its outcome. */
export type Owner = { pid: number; startedAt: string };

/** The factory process start, as the kernel's elapsed time would report it. */
export function currentOwner(): Owner {
  return {
    pid: process.pid,
    startedAt: new Date(performance.timeOrigin).toISOString(),
  };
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
  return (
    (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 +
      Number(seconds)) *
    1000
  );
}

function processExists(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    return hasCode(error, "EPERM") ? true : null;
  }
}

/** How to read a process's elapsed time: the `ps` to run and how long to wait for it. */
export type Inspection = { ps?: string; timeoutMs?: number };

function elapsedTime(pid: number, inspection: Inspection) {
  return new Promise<number | null>((resolve) => {
    execFile(
      inspection.ps ?? "ps",
      ["-o", "etime=", "-p", String(pid)],
      {
        env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
        timeout: inspection.timeoutMs ?? 5_000,
        killSignal: "SIGKILL",
      },
      (error, stdout) => resolve(error ? null : parseElapsed(stdout)),
    );
  });
}

/**
 * True when the owner is running, false when it has certainly stopped and null when this
 * cannot be determined. A process ID reused by an unrelated process counts as stopped:
 * that process started at a different time.
 */
export async function ownerAlive(
  owner: Owner,
  now = () => new Date(),
  inspection: Inspection = {},
): Promise<boolean | null> {
  const exists = processExists(owner.pid);
  if (exists !== true) return exists;
  const elapsed = await elapsedTime(owner.pid, inspection);
  // A timeout or inspection failure alone says nothing about the owner's liveness.
  if (elapsed === null)
    return processExists(owner.pid) === false ? false : null;
  const started = now().getTime() - elapsed;
  return Math.abs(started - Date.parse(owner.startedAt)) <= START_TOLERANCE_MS;
}
