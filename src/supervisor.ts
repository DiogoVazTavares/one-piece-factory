// Every process the factory launches starts its own process group and is tracked by the
// current run's supervisor. Stopping a run, whether by Ctrl+C, its deadline or exhausted
// quota, freezes and then kills each process tree, so no descendant outlives the run.
// Native Codex helpers are threads of the Codex process and stop with it.
import { AsyncLocalStorage } from "node:async_hooks";

/** One deadline covers the whole run, measured from submission. */
export const RUN_DEADLINE_MS = 60 * 60_000;

export type StopReason = "interrupted" | "deadline" | "quota";

const MESSAGES: Record<StopReason, string> = {
  interrupted: "The run was interrupted.",
  deadline: "The run's deadline passed.",
  quota: "Codex usage limit reached. No other provider or API key is used; try again after it resets.",
};

/** The run stopped for a reason outside the work itself. The message is factory-written. */
export class RunStopped extends Error {
  constructor(readonly reason: StopReason, message = MESSAGES[reason]) { super(message); }
}

export type Supervisor = {
  readonly deadline: Date;
  /** Why the run stopped, or null while it may continue. */
  readonly stopped: StopReason | null;
  /** Stops every tracked process tree. Later launches fail. The first reason wins. */
  stop(reason: StopReason): void;
  /**
   * Runs an action that changes remote state, such as a push. If the run stops before the
   * action confirms, its description is reported as an uncertain remote effect.
   */
  remoteEffect<T>(description: string, action: () => Promise<T>): Promise<T>;
  readonly uncertainRemoteEffects: string[];
  /** Clears the deadline timer. */
  close(): void;
};

const storage = new AsyncLocalStorage<Supervisor>();
/** Process groups still running, across all supervisors, killed if the factory exits early. */
const running = new Set<number>();
let exitHook = false;

export type SupervisorOptions = { deadline: Date; onStop?: (reason: StopReason) => void };

export function createSupervisor(options: SupervisorOptions): Supervisor {
  let stopped: StopReason | null = null;
  const pending = new Set<string>();
  const stop = (reason: StopReason) => {
    if (stopped) return;
    stopped = reason;
    clearTimeout(timer);
    options.onStop?.(reason);
    for (const pid of children) terminate(pid);
  };
  const children = new Set<number>();
  const timer = setTimeout(() => stop("deadline"), Math.max(0, options.deadline.getTime() - Date.now()));
  timer.unref?.();
  const supervisor: Supervisor & { children: Set<number> } = {
    deadline: options.deadline,
    get stopped() { return stopped; },
    stop,
    children,
    async remoteEffect(description, action) {
      pending.add(description);
      try {
        const result = await action();
        pending.delete(description);
        return result;
      } catch (error) {
        if (!stopped) pending.delete(description);
        throw error;
      }
    },
    get uncertainRemoteEffects() { return stopped ? [...pending] : []; },
    close() { clearTimeout(timer); },
  };
  return supervisor;
}

/** Runs `action` with `supervisor` tracking every process launched through `spawn`. */
export function supervise<T>(supervisor: Supervisor, action: () => Promise<T>): Promise<T> {
  return storage.run(supervisor, action);
}

export function currentSupervisor(): Supervisor | undefined {
  return storage.getStore();
}

/** Throws if the current run has stopped or its deadline has passed. */
export function checkpoint() {
  const supervisor = currentSupervisor();
  if (!supervisor) return;
  if (!supervisor.stopped && Date.now() >= supervisor.deadline.getTime()) supervisor.stop("deadline");
  if (supervisor.stopped) throw new RunStopped(supervisor.stopped);
}

/** The reason a failure happened, if the run had stopped: a stop outranks the error it caused. */
export function stopOf(error: unknown): RunStopped | null {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof RunStopped) return current;
  }
  const reason = currentSupervisor()?.stopped;
  return reason ? new RunStopped(reason) : null;
}

/** The failure to record for a step, including why and what remains uncertain if the run stopped. */
export function stepFailure(step: string, error: unknown, reason: string) {
  const stop = stopOf(error);
  if (!stop) return { step, reason };
  return { step, reason: stop.message, stoppedBy: stop.reason, uncertainRemoteEffects: currentSupervisor()?.uncertainRemoteEffects ?? [] };
}

/**
 * Launches a process in its own process group, tracked by the current supervisor. Anything
 * the process leaves behind in its group is killed when it exits.
 */
export function spawn<const In extends "ignore" | "pipe">(command: string[], options: { cwd?: string; env?: Record<string, string>; stdin: In }) {
  const supervisor = currentSupervisor() as (Supervisor & { children: Set<number> }) | undefined;
  checkpoint();
  const child = Bun.spawn(command, { ...options, stdout: "pipe", stderr: "pipe", detached: true });
  const { pid } = child;
  running.add(pid);
  supervisor?.children.add(pid);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => { for (const group of running) terminate(group); });
  }
  void child.exited.finally(() => {
    running.delete(pid);
    supervisor?.children.delete(pid);
    signal(-pid, "SIGKILL");
  });
  return child;
}

function signal(pid: number, name: NodeJS.Signals) {
  try { process.kill(pid, name); } catch { /* Already gone. */ }
}

type Entry = { pid: number; ppid: number; pgid: number };

function processTable(): Entry[] {
  const result = Bun.spawnSync(["/bin/ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="], { stdout: "pipe", stderr: "ignore" });
  return result.stdout.toString().split("\n").flatMap(line => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    return pid && ppid !== undefined && pgid !== undefined && Number.isSafeInteger(pid) ? [{ pid, ppid, pgid }] : [];
  });
}

/** The root, its descendants and the members of its process group. */
function tree(table: Entry[], root: number): number[] {
  const members = new Set(table.filter(entry => entry.pid === root || entry.pgid === root).map(entry => entry.pid));
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      if (members.has(entry.ppid) && !members.has(entry.pid)) { members.add(entry.pid); grew = true; }
    }
  }
  members.delete(process.pid);
  return [...members];
}

/**
 * Stops a process tree without leaving orphans: every member is suspended first, so none can
 * start new processes or be re-parented away from the tree, then all are killed.
 */
export function terminate(root: number) {
  const frozen = new Set<number>();
  for (let round = 0; round < 50; round++) {
    const fresh = tree(processTable(), root).filter(pid => !frozen.has(pid));
    if (fresh.length === 0) break;
    for (const pid of fresh) { signal(pid, "SIGSTOP"); frozen.add(pid); }
  }
  for (const pid of frozen) signal(pid, "SIGKILL");
  signal(-root, "SIGKILL");
}
