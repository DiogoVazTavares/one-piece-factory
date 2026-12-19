// A process group alone loses a daemon that calls setsid. Darwin keeps the
// original parent's unique process identifier even after adoption by launchd.
import { dlopen, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

const darwin =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libproc.dylib", {
        proc_listchildpids: { args: ["i32", "ptr", "i32"], returns: "i32" },
        proc_pidfdinfo: {
          args: ["i32", "i32", "i32", "ptr", "i32"],
          returns: "i32",
        },
        proc_pidinfo: {
          args: ["i32", "i32", "u64", "ptr", "i32"],
          returns: "i32",
        },
      }).symbols
    : null;

const PROC_PIDUNIQIDENTIFIERINFO = 17;
// proc_uniqidentifierinfo starts with a 16-byte UUID, then the process and parent IDs.
const identity = new BigUint64Array(7);
const PROC_PIDFDSOCKETINFO = 3;
const socket = new BigUint64Array(99); // Darwin socket_fdinfo, 792 bytes

function outputSocket(pid: number, fd: number) {
  // Bun uses a Unix socket pair for each piped output on macOS. Compare the
  // opaque kernel handle (socket_fdinfo.psi.soi_so), never the stream content.
  if (
    darwin?.proc_pidfdinfo(
      pid,
      fd,
      PROC_PIDFDSOCKETINFO,
      ptr(socket),
      socket.byteLength,
    ) === socket.byteLength
  ) {
    return socket[20] || undefined;
  }
}

export function follow(root: number, tag: string) {
  if (!darwin) {
    // Linux test runners expose the inherited launch marker in procfs.
    return {
      matches(pid: number) {
        try {
          return readFileSync(`/proc/${pid}/environ`, "utf8")
            .split("\0")
            .includes(`ONE_PIECE_LAUNCH=${tag}`);
        } catch {
          return false;
        }
      },
      close() {},
      captureOutputs() {},
      hasAdoptedChild() {
        return false;
      },
    };
  }
  const { proc_listchildpids, proc_pidinfo } = darwin;
  const known = new Set<bigint>();
  const children = new Int32Array(1024);
  const outputs = new Set<bigint>();
  const identify = (pid: number) =>
    proc_pidinfo(
      pid,
      PROC_PIDUNIQIDENTIFIERINFO,
      0,
      ptr(identity),
      identity.byteLength,
    ) === identity.byteLength;
  // Sample only this launch, never all processes on a timer. Remember kernel
  // identities rather than PIDs, which can be reused during a long session.
  function sample() {
    const queue = new Set([root]);
    for (const pid of queue) {
      if (!identify(pid)) continue;
      known.add(identity[2]!);
      const count = proc_listchildpids(pid, ptr(children), children.byteLength);
      for (let i = 0; i < Math.min(count, children.length); i++)
        queue.add(children[i]!);
    }
  }
  sample();
  const timer = setInterval(sample, 5);
  timer.unref();
  return {
    hasAdoptedChild() {
      const count = proc_listchildpids(1, ptr(children), children.byteLength);
      for (let i = 0; i < Math.min(count, children.length); i++) {
        if (this.matches(children[i]!)) return true;
      }
      return false;
    },
    captureOutputs() {
      // A launcher can fork and exit between samples. Capture the live root's
      // output handles during shutdown to identify those pipe holders too.
      for (const fd of [1, 2]) {
        const handle = outputSocket(root, fd);
        if (handle) outputs.add(handle);
      }
    },
    matches(pid: number) {
      if (identify(pid) && (known.has(identity[2]!) || known.has(identity[3]!)))
        return true;
      return (
        outputs.size > 0 &&
        (outputs.has(outputSocket(pid, 1) ?? 0n) ||
          outputs.has(outputSocket(pid, 2) ?? 0n))
      );
    },
    close() {
      clearInterval(timer);
    },
  };
}
