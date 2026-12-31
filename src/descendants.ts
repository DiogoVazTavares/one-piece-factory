// Finds the processes that belong to a launch. A process group alone loses a daemon that
// calls setsid, and a PID alone can be reused by an unrelated process. Darwin gives every
// process a unique ID that is never reused, and keeps the original parent's unique ID even
// after adoption by launchd. Linux identifies a process by its PID and kernel start time.
import { readdirSync, readFileSync } from "node:fs";

/** A running process. `id` tells it apart from a later process with the same PID. */
export type ProcessEntry = {
  pid: number;
  ppid: number;
  pgid: number;
  id: bigint;
  /** The original parent's identity, where the kernel keeps it (Darwin). */
  parentId?: bigint;
};

const darwin = process.platform === "darwin" ? await loadLibproc() : null;

/** Node has no stable FFI, so Koffi's prebuilt Node-API binary calls the system's libproc. */
async function loadLibproc() {
  const { default: koffi } = await import("koffi");
  const library = koffi.load("/usr/lib/libproc.dylib");
  type Buffer = NodeJS.ArrayBufferView;
  return {
    // Keep the handle reachable. Bun 1.3 aborts if Koffi finalizes a collected library.
    library,
    listPids: library.func("int proc_listallpids(void *buffer, int size)") as (
      buffer: Buffer | null,
      size: number,
    ) => number,
    listChildren: library.func(
      "int proc_listchildpids(int pid, void *buffer, int size)",
    ) as (pid: number, buffer: Buffer, size: number) => number,
    pidInfo: library.func(
      "int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size)",
    ) as (
      pid: number,
      flavor: number,
      arg: number,
      buffer: Buffer,
      size: number,
    ) => number,
    fdInfo: library.func(
      "int proc_pidfdinfo(int pid, int fd, int flavor, void *buffer, int size)",
    ) as (
      pid: number,
      fd: number,
      flavor: number,
      buffer: Buffer,
      size: number,
    ) => number,
  };
}

// Both flavors are readable for every user's processes. With a zero argument they fail for
// zombies, which need no cleanup.
const PROC_PIDT_SHORTBSDINFO = 13; // Starts with the PID, parent PID and process group ID.
const short = new Uint32Array(16);
const PROC_PIDUNIQIDENTIFIERINFO = 17; // A 16-byte UUID, then the process and parent IDs.
const unique = new BigUint64Array(7);
const PROC_PIDFDSOCKETINFO = 3;
const socket = new BigUint64Array(99); // Darwin socket_fdinfo, 792 bytes
const children = new Int32Array(1024);

function readUnique(pid: number, zombies = false) {
  return (
    darwin!.pidInfo(
      pid,
      PROC_PIDUNIQIDENTIFIERINFO,
      zombies ? 1 : 0,
      unique,
      unique.byteLength,
    ) === unique.byteLength
  );
}

function darwinEntry(pid: number): ProcessEntry | undefined {
  // Read the identity first. If the PID is reused before the second call, the identity is
  // stale and `signalProcess` refuses it.
  if (!readUnique(pid)) return;
  const id = unique[2]!;
  const parentId = unique[3]!;
  if (
    darwin!.pidInfo(pid, PROC_PIDT_SHORTBSDINFO, 0, short, short.byteLength) !==
    short.byteLength
  )
    return;
  return { pid, ppid: short[1]!, pgid: short[2]!, id, parentId };
}

/** One read of /proc/<pid>/stat gives a consistent view of the process. */
function linuxEntry(pid: number, zombies = false): ProcessEntry | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return;
  }
  // The command name is in parentheses and may itself contain spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!zombies && /^[ZX]/.test(fields[0]!)) return;
  return {
    pid,
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    id: BigInt(fields[19]!),
  };
}

/** Every running process. Throws if the system cannot list them. */
export function processTable(): ProcessEntry[] {
  let pids: Iterable<number>;
  if (darwin) {
    const buffer = new Int32Array(darwin.listPids(null, 0) + 1024);
    const count = darwin.listPids(buffer, buffer.byteLength);
    if (count <= 0) throw new Error("Cannot list processes.");
    pids = buffer.subarray(0, count);
  } else {
    pids = readdirSync("/proc").map(Number).filter(Boolean);
  }
  const table: ProcessEntry[] = [];
  for (const pid of pids) {
    const entry = darwin ? darwinEntry(pid) : linuxEntry(pid);
    if (entry) table.push(entry);
  }
  return table;
}

/** The identity of the process that has this PID now. */
export function identify(pid: number, zombies = false): bigint | undefined {
  if (!darwin) return linuxEntry(pid, zombies)?.id;
  return readUnique(pid, zombies) ? unique[2]! : undefined;
}

function outputSocket(pid: number, fd: number) {
  // Node and Bun use a Unix socket pair for each piped output on macOS. Compare the
  // opaque kernel handle (socket_fdinfo.psi.soi_so), never the stream content.
  if (
    darwin?.fdInfo(pid, fd, PROC_PIDFDSOCKETINFO, socket, socket.byteLength) ===
    socket.byteLength
  )
    return socket[20] || undefined;
}

export type Tracker = {
  readonly root: number;
  /** The launched process itself, or undefined if it could not be identified. */
  readonly rootId: bigint | undefined;
  /** Set once the launched process has been reaped, which frees its PID for reuse. */
  reaped: boolean;
  /** Whether a process adopted by init belongs to this launch. */
  matches(entry: Pick<ProcessEntry, "pid" | "id" | "parentId">): boolean;
  hasAdoptedChild(): boolean;
  captureOutputs(): void;
  close(): void;
};

/** Follows a process that has just been launched and not yet reaped. */
export function follow(root: number, tag: string): Tracker {
  // Until it is reaped, even a process that has already exited keeps its PID.
  const rootId = identify(root, true);
  if (!darwin) {
    // Linux test runners expose the inherited launch marker in procfs.
    return {
      root,
      rootId,
      reaped: false,
      matches({ pid }) {
        try {
          return readFileSync(`/proc/${pid}/environ`, "utf8")
            .split("\0")
            .includes(`ONE_PIECE_LAUNCH=${tag}`);
        } catch {
          return false;
        }
      },
      hasAdoptedChild: () => false,
      captureOutputs() {},
      close() {},
    };
  }
  const { listChildren } = darwin;
  const known = new Set<bigint>(rootId === undefined ? [] : [rootId]);
  const outputs = new Set<bigint>();
  // Sample only this launch, never all processes on a timer. Remember kernel
  // identities rather than PIDs, which can be reused during a long session.
  function sample() {
    if (identify(root) !== rootId) return;
    const queue = new Set([root]);
    for (const pid of queue) {
      if (!readUnique(pid)) continue;
      known.add(unique[2]!);
      const count = listChildren(pid, children, children.byteLength);
      for (let i = 0; i < Math.min(count, children.length); i++)
        queue.add(children[i]!);
    }
  }
  sample();
  const timer = setInterval(sample, 5);
  timer.unref();
  const matches: Tracker["matches"] = ({ pid, id, parentId }) =>
    known.has(id) ||
    (parentId !== undefined && known.has(parentId)) ||
    (outputs.size > 0 &&
      [1, 2].some((fd) => outputs.has(outputSocket(pid, fd) ?? 0n)));
  return {
    root,
    rootId,
    reaped: false,
    matches,
    hasAdoptedChild() {
      const count = listChildren(1, children, children.byteLength);
      for (let i = 0; i < Math.min(count, children.length); i++) {
        const entry = darwinEntry(children[i]!);
        if (entry && matches(entry)) return true;
      }
      return false;
    },
    captureOutputs() {
      if (identify(root) !== rootId) return;
      // A launcher can fork and exit between samples. Capture the live root's
      // output handles during shutdown to identify those pipe holders too.
      for (const fd of [1, 2]) {
        const handle = outputSocket(root, fd);
        if (handle) outputs.add(handle);
      }
    },
    close() {
      clearInterval(timer);
    },
  };
}

/**
 * Whether another process may now have the root's PID. The kernel keeps a PID reserved while
 * its process group has members, so the group of that number is not this launch's either. A
 * launch that was never identified is matched by PID alone, but only until it is reaped:
 * after that nothing can tell it from a process that reused the PID.
 */
function reusedBy({ rootId, reaped }: Tracker, current: bigint | undefined) {
  if (rootId === undefined) return reaped;
  return current !== undefined && current !== rootId;
}

/** The root, its descendants and the members of its process group. */
export function launchMembers(
  table: ProcessEntry[],
  tracker: Tracker,
): ProcessEntry[] {
  const { root } = tracker;
  const reused = reusedBy(tracker, table.find(({ pid }) => pid === root)?.id);
  const members = new Set<number>();
  for (const entry of table) {
    if (
      (!reused && (entry.pid === root || entry.pgid === root)) ||
      (entry.ppid === 1 && tracker.matches(entry))
    )
      members.add(entry.pid);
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
  return table.filter(({ pid }) => members.has(pid));
}

/** Signals the identified process, and never a later process that reused its PID. */
export function signalProcess(
  { pid, id }: Pick<ProcessEntry, "pid" | "id">,
  name: NodeJS.Signals,
) {
  if (identify(pid) === id) send(pid, name);
}

/** Signals the launch's process group unless its number now belongs to something else. */
export function signalGroup(tracker: Tracker, name: NodeJS.Signals) {
  if (!reusedBy(tracker, identify(tracker.root, true)))
    send(-tracker.root, name);
  else if (tracker.rootId === undefined)
    console.error(
      "A subprocess could not be identified. Process cleanup could not be confirmed.",
    );
}

function send(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    // Darwin can return EPERM for a group with only zombies left.
    if (pid < 0 && !groupRunning(-pid)) return;
    console.error(
      "Could not signal a subprocess. Process cleanup could not be confirmed.",
    );
  }
}

function groupRunning(pgid: number) {
  try {
    return processTable().some((entry) => entry.pgid === pgid);
  } catch {
    return true;
  }
}
