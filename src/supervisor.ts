// Every process the factory launches starts its own process group and is tracked by the
// current run's supervisor. Stopping a run, whether by Ctrl+C, its deadline or exhausted
// quota, freezes and kills the processes identified as belonging to each launch.
// Native Codex helpers are threads of the Codex process and stop with it.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn as launch } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";
import {
  follow,
  launchMembers,
  processTable,
  signalGroup,
  signalProcess,
  type ProcessEntry,
  type Tracker,
} from "./descendants.ts";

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
  readonly reason: StopReason;

  constructor(reason: StopReason, message = MESSAGES[reason]) {
    super(message);
    this.reason = reason;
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
const running = new Map<number, Tracker>();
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

/** "pipe" leaves stdin to the caller. Bytes are written in full, then stdin is closed. */
export type StdinMode = "ignore" | "pipe" | Uint8Array;

export type Subprocess<In extends StdinMode = StdinMode> = {
  readonly pid: number;
  readonly stdin: In extends "pipe" ? Writable : null;
  /** The exit status, or 128 plus the signal number. */
  readonly exited: Promise<number>;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /**
   * Kills the process tree and stops waiting for its output. A descendant that was missed
   * and keeps writing cannot hold the caller past the drain limit.
   */
  kill(): void;
};

/**
 * Launches a process in its own process group, tracked by the current supervisor. Anything
 * the process leaves behind in its group is killed when it exits. Rejects with the system's
 * error if the process cannot start.
 */
export async function spawn<const In extends StdinMode>(
  command: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin: In },
): Promise<Subprocess<In>> {
  const supervisor = currentSupervisor();
  checkpoint();
  const [file, ...args] = command;
  if (file === undefined) throw new Error("No command to launch.");
  const tag = process.platform === "linux" ? crypto.randomUUID() : "";
  // Node copies its own NODE_V8_COVERAGE into every child whose environment does not name it.
  const given: NodeJS.ProcessEnv | undefined = options.env && {
    NODE_V8_COVERAGE: undefined,
    ...options.env,
  };
  const env = tag
    ? { ...(given ?? process.env), ONE_PIECE_LAUNCH: tag }
    : given;
  const child = launch(file, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(env ? { env } : {}),
    stdio: [options.stdin === "ignore" ? "ignore" : "pipe", "pipe", "pipe"],
    detached: true,
  });
  const { pid } = child;
  // Node reports a failed launch through an event on the next tick.
  if (pid === undefined)
    throw await new Promise<Error>((resolve) => child.once("error", resolve));
  // Everything up to the return is synchronous, so a stop cannot miss the new process.
  const tracker = follow(pid, tag);
  running.set(pid, tracker);
  const untrack = supervisor?.track(pid);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const group of running.keys()) terminate(group);
    });
  }
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code, signal) => {
      untrack?.();
      // The process ID is free for reuse from here on.
      tracker.reaped = true;
      if (running.get(pid) === tracker) {
        if (tracker.hasAdoptedChild()) terminate(pid);
        else {
          tracker.close();
          running.delete(pid);
          signalGroup(tracker, "SIGKILL");
        }
      }
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
    });
  });
  const { stdin } = child;
  // A process may exit or close its input before reading all of it. Its exit status says
  // whether that was a failure, so a broken pipe is not an error of its own.
  stdin?.on("error", () => undefined);
  if (options.stdin instanceof Uint8Array) stdin!.end(options.stdin);
  let killed = false;
  const abandoned = () => killed;
  return {
    pid,
    stdin: (options.stdin === "pipe" ? stdin : null) as Subprocess<In>["stdin"],
    exited,
    get signalCode() {
      return child.signalCode;
    },
    stdout: boundedOutput(child.stdout!, exited, abandoned),
    stderr: boundedOutput(child.stderr!, exited, abandoned),
    kill() {
      killed = true;
      terminate(pid);
    },
  };
}

/** How long an output pipe may stay silent after the process that owned it has exited. */
const DRAIN_MS = 1500;

// A missed descendant can hold a pipe open long after the leader exits. Allow
// buffered output to drain, then close the pipe and report uncertainty.
function boundedOutput(
  source: Readable,
  exited: Promise<number>,
  abandoned: () => boolean,
) {
  const supervisor = currentSupervisor();
  let finished = false;
  let failure: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Set while the consumer wants output and the pipe has none. */
  let wake: (() => void) | undefined;
  function done() {
    finished = true;
    clearTimeout(timer);
  }
  /** Node reports the end of a pipe only to a read that finds it empty. */
  function probe() {
    if (!finished && source.readableLength === 0) source.read();
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Listening from the start also keeps Node from discarding output that is still unread
      // when the process exits. Node stops reading the pipe once its buffer is full.
      source.on("readable", () => {
        if (wake) wake();
        else probe();
      });
      // The end does not wait for the consumer, which still gets the output already queued.
      source.on("end", () => {
        if (!finished) {
          done();
          controller.close();
        }
        wake?.();
      });
      source.on("close", () => wake?.());
      source.on("error", (error) => {
        failure = error;
        wake?.();
      });
      void exited.then(() => {
        if (finished) return;
        timer = setTimeout(() => {
          const stopped = supervisor?.stopped;
          // A slow consumer is not a held pipe, unless the caller no longer waits for it.
          if (!wake && !stopped && !abandoned()) {
            timer?.refresh();
            return;
          }
          // Take what has already arrived. A pipe that ended behind it then says so.
          for (;;) {
            const chunk = source.read() as Uint8Array | null;
            if (!chunk) break;
            controller.enqueue(chunk);
          }
          setImmediate(() => {
            if (finished) return;
            done();
            const message =
              "A subprocess output pipe remained open. Process cleanup could not be confirmed.";
            console.error(message);
            // A caller that gave up on the process keeps the output it got.
            if (stopped || !abandoned()) controller.error(new Error(message));
            else controller.close();
            source.destroy();
          });
        }, DRAIN_MS);
        timer.unref();
      });
    },
    async pull(controller) {
      while (!finished) {
        const chunk = source.read() as Uint8Array | null;
        if (chunk) {
          controller.enqueue(chunk);
          // Keep draining legitimate backlogs while the reader is making progress.
          if (!supervisor?.stopped && !abandoned()) timer?.refresh();
          probe();
          return;
        }
        if (failure || source.destroyed) {
          done();
          throw failure ?? new Error("A subprocess output pipe closed early.");
        }
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    },
    cancel() {
      done();
      source.destroy();
    },
  });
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
  const frozen = new Map<number, ProcessEntry>();
  const freeze = (entry: ProcessEntry) => {
    signalProcess(entry, "SIGSTOP");
    frozen.set(entry.pid, entry);
  };
  try {
    for (let round = 0; round < 50; round++) {
      const fresh = launchMembers(processTable(), tracker).filter(
        ({ pid, id }) => frozen.get(pid)?.id !== id,
      );
      if (fresh.length === 0) return;
      fresh.forEach(freeze);
      // The suspended root keeps its output handles open, so nothing else can reuse them.
      if (round === 0) tracker.captureOutputs();
    }
    console.error(
      "Process tree kept growing. Process cleanup could not be confirmed.",
    );
  } catch {
    console.error(
      "Could not inspect subprocesses. Process cleanup could not be confirmed.",
    );
  } finally {
    signalGroup(tracker, "SIGKILL");
    for (const entry of frozen.values()) signalProcess(entry, "SIGKILL");
  }
}
