// Every process the factory launches starts its own process group and is tracked by the
// current run's supervisor. Stopping a run, whether by Ctrl+C, its deadline or exhausted
// quota, freezes and kills the processes identified as belonging to each launch.
// Native Codex helpers are threads of the Codex process and stop with it.
import { AsyncLocalStorage } from "node:async_hooks";
import { follow } from "./descendants";

/** One deadline covers the whole run, measured from submission. */
export const RUN_DEADLINE_MS = 60 * 60_000;

export type StopReason = "interrupted" | "deadline" | "quota";

const MESSAGES: Record<StopReason, string> = {
  interrupted: "The run was interrupted.",
  deadline: "The run's deadline passed.",
  quota:
    "Codex usage limit reached. No other provider or API key is used; try again after it resets.",
};

/** The run stopped for a reason outside the work itself. The message is factory-written. */
export class RunStopped extends Error {
  constructor(
    readonly reason: StopReason,
    message = MESSAGES[reason],
  ) {
    super(message);
  }
}

export type Supervisor = {
  readonly deadline: Date;
  track(pid: number): () => void;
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
const running = new Map<number, ReturnType<typeof follow>>();
let exitHook = false;

export type SupervisorOptions = {
  deadline: Date;
  onStop?: (reason: StopReason) => void;
};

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
  const timer = setTimeout(
    () => stop("deadline"),
    Math.max(0, options.deadline.getTime() - Date.now()),
  );
  timer.unref?.();
  const supervisor: Supervisor = {
    deadline: options.deadline,
    get stopped() {
      return stopped;
    },
    stop,
    track(pid) {
      children.add(pid);
      return () => children.delete(pid);
    },
    async remoteEffect(description, action) {
      checkpoint(supervisor);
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
    get uncertainRemoteEffects() {
      return stopped ? [...pending] : [];
    },
    close() {
      clearTimeout(timer);
    },
  };
  return supervisor;
}

/** Runs `action` with `supervisor` tracking every process launched through `spawn`. */
export function supervise<T>(
  supervisor: Supervisor,
  action: () => Promise<T>,
): Promise<T> {
  return storage.run(supervisor, action);
}

export function currentSupervisor(): Supervisor | undefined {
  return storage.getStore();
}

/** Throws if the current run has stopped or its deadline has passed. */
export function checkpoint(supervisor = currentSupervisor()) {
  if (!supervisor) return;
  if (!supervisor.stopped && Date.now() >= supervisor.deadline.getTime())
    supervisor.stop("deadline");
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
  return {
    step,
    reason: stop.message,
    stoppedBy: stop.reason,
    uncertainRemoteEffects: currentSupervisor()?.uncertainRemoteEffects ?? [],
  };
}

/**
 * Launches a process in its own process group, tracked by the current supervisor. Anything
 * the process leaves behind in its group is killed when it exits.
 */
export function spawn<const In extends "ignore" | "pipe" | Uint8Array>(
  command: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin: In },
) {
  const supervisor = currentSupervisor();
  checkpoint();
  const tag = process.platform === "linux" ? crypto.randomUUID() : "";
  const env = tag
    ? { ...(options.env ?? process.env), ONE_PIECE_LAUNCH: tag }
    : options.env;
  const child = Bun.spawn(command, {
    ...options,
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const { pid } = child;
  const tracker = follow(pid, tag);
  running.set(pid, tracker);
  const untrack = supervisor?.track(pid);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const group of running.keys()) terminate(group);
    });
  }
  void child.exited.finally(() => {
    untrack?.();
    if (!running.has(pid)) return;
    if (tracker.hasAdoptedChild()) return terminate(pid);
    tracker.close();
    running.delete(pid);
    signal(-pid, "SIGKILL");
  });
  return {
    pid,
    stdin: child.stdin,
    exited: child.exited,
    get signalCode() {
      return child.signalCode;
    },
    stdout: boundedOutput(child.stdout, child.exited),
    stderr: boundedOutput(child.stderr, child.exited),
  };
}

// A missed descendant can hold a pipe open long after the leader exits. Allow
// buffered events to drain, then cancel the native reader and report uncertainty.
function boundedOutput(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<number>,
) {
  const reader = stream.getReader();
  const supervisor = currentSupervisor();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function done() {
    finished = true;
    clearTimeout(timer);
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      void exited.then(() => {
        if (finished) return;
        timer = setTimeout(() => {
          done();
          const message =
            "A subprocess output pipe remained open. Process cleanup could not be confirmed.";
          console.error(message);
          controller.error(new Error(message));
          void reader.cancel().catch(() => undefined);
        }, 1500);
        timer.unref();
      });
    },
    async pull(controller) {
      const chunk = await reader.read().catch((error) => {
        done();
        throw error;
      });
      if (finished) return;
      if (chunk.done) {
        done();
        controller.close();
      } else {
        controller.enqueue(chunk.value);
        // Keep draining legitimate backlogs while the reader is making progress.
        if (!supervisor?.stopped) timer?.refresh();
      }
    },
    cancel() {
      done();
      return reader.cancel();
    },
  });
}

function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    // Darwin can return EPERM for a group with only zombies left.
    if (
      pid < 0 &&
      !processTable().some((entry) => entry.pgid === -pid && !entry.zombie)
    )
      return;
    console.error(
      "Could not signal a subprocess. Process cleanup could not be confirmed.",
    );
  }
}

type Entry = { pid: number; ppid: number; pgid: number; zombie: boolean };

function processTable(): Entry[] {
  const result = Bun.spawnSync(
    [
      "/bin/ps",
      "-A",
      "-o",
      "pid=",
      "-o",
      "ppid=",
      "-o",
      "pgid=",
      "-o",
      "stat=",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  if (result.exitCode !== 0)
    console.error(
      "Could not inspect subprocesses. Process cleanup could not be confirmed.",
    );
  return result.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      const [pid, ppid, pgid] = fields.slice(0, 3).map(Number);
      return pid &&
        ppid !== undefined &&
        pgid !== undefined &&
        Number.isSafeInteger(pid)
        ? [{ pid, ppid, pgid, zombie: fields[3]?.startsWith("Z") === true }]
        : [];
    });
}

/** The root, its descendants and the members of its process group. */
function tree(
  table: Entry[],
  root: number,
  tracker: ReturnType<typeof follow>,
): number[] {
  const members = new Set<number>();
  for (const { pid, ppid, pgid } of table) {
    if (pid === root || pgid === root || (ppid === 1 && tracker.matches(pid)))
      members.add(pid);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      if (members.has(entry.ppid) && !members.has(entry.pid)) {
        members.add(entry.pid);
        grew = true;
      }
    }
  }
  members.delete(process.pid);
  return [...members];
}

/**
 * Suspend discovered processes before rescanning for late forks. Always kill
 * suspended members, even when the process table becomes unavailable.
 */
export function terminate(root: number) {
  const tracker = running.get(root);
  if (!tracker) return;
  running.delete(root);
  tracker.close();
  tracker.captureOutputs();
  const frozen = new Set<number>();
  try {
    for (let round = 0; round < 50; round++) {
      const fresh = tree(processTable(), root, tracker).filter(
        (pid) => !frozen.has(pid),
      );
      if (fresh.length === 0) return;
      for (const pid of fresh) {
        signal(pid, "SIGSTOP");
        frozen.add(pid);
      }
    }
    console.error(
      "Process tree kept growing. Process cleanup could not be confirmed.",
    );
  } finally {
    signal(-root, "SIGKILL");
    for (const pid of frozen) signal(pid, "SIGKILL");
  }
}
